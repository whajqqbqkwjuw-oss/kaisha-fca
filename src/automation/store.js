'use strict';

/**
 * @module automation/store
 * @description Persistence adapters for the automation system.
 *
 * Three adapters share one tiny interface so the manager never cares where the
 * data lives:
 *
 * - `createMemoryStore()` — process-local, lost on exit (default; tests).
 * - `createFileStore({ file })` — a single JSON document written atomically.
 * - `createMongoStore({ db })` — uses a MongoDB `Db` instance you already own.
 *   MongoDB is **not** a dependency of this library: pass the `db` object from
 *   your application's existing connection.
 *
 * Interface:
 * ```js
 * store.get(collection, key)          // value | null
 * store.set(collection, key, value)   // void
 * store.delete(collection, key)       // void
 * store.list(collection)              // Array<{key, value}>
 * store.clear(collection)             // void
 * ```
 *
 * Nothing here ever stores credentials: automation state, schedules, backups
 * and execution logs only.
 */

const fs = require('node:fs');
const path = require('node:path');

/**
 * @typedef {object} AutomationStore
 * @property {string} kind
 * @property {(collection: string, key: string) => any} get
 * @property {(collection: string, key: string, value: any) => void} set
 * @property {(collection: string, key: string) => void} delete
 * @property {(collection: string) => Array<{key: string, value: any}>} list
 * @property {(collection: string) => void} clear
 * @property {() => Promise<void>} close
 */


/** Monotonic counter so appended keys sort in insertion order. */
let appendSequence = 0;

/**
 * Adds a `push(collection, value, { max })` helper to a store.
 *
 * Appended entries are keyed by timestamp + sequence, so `list()` returns them
 * in insertion order, and the collection is trimmed to `max` entries so logs
 * cannot grow without bound.
 *
 * @template {object} T
 * @param {T} store
 * @returns {T & { push: (collection: string, value: any, options?: { max?: number }) => Promise<any> }}
 */
function attachPush(store) {
  const target = store;
  target.push = async (collection, value, options = {}) => {
    const cap = Number.isInteger(options.max) ? options.max : 1000;
    appendSequence += 1;
    const key = `${Date.now().toString(36)}-${String(appendSequence).padStart(6, '0')}`;
    await target.set(collection, key, value);
    const entries = await target.list(collection);
    if (entries.length > cap) {
      const ordered = entries.slice().sort((a, b) => String(a.key).localeCompare(String(b.key)));
      for (const entry of ordered.slice(0, ordered.length - cap)) {
        await target.delete(collection, entry.key);
      }
    }
    return value;
  };
  return target;
}

/**
 * Creates an in-memory store.
 *
 * @returns {AutomationStore}
 */
function createMemoryStore() {
  /** @type {Map<string, Map<string, any>>} */
  const data = new Map();

  const bucket = (collection) => {
    if (!data.has(collection)) data.set(collection, new Map());
    return data.get(collection);
  };

  return attachPush({
    kind: 'memory',
    get: (collection, key) => (bucket(collection).has(key) ? clone(bucket(collection).get(key)) : null),
    set: (collection, key, value) => { bucket(collection).set(key, clone(value)); },
    delete: (collection, key) => { bucket(collection).delete(key); },
    list: (collection) => [...bucket(collection).entries()].map(([key, value]) => ({ key, value: clone(value) })),
    clear: (collection) => { bucket(collection).clear(); },
    async close() {},
  });
}

/**
 * Deep-clones plain data so callers cannot mutate stored state by reference.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function clone(value) {
  if (value === null || typeof value !== 'object') return value;
  return JSON.parse(JSON.stringify(value));
}

/**
 * Creates a JSON-file store. Writes are atomic (temp file + rename) so a crash
 * cannot leave a half-written document behind.
 *
 * @param {object} options
 * @param {string} options.file
 * @param {(message: string) => void} [options.onWarning]
 * @returns {AutomationStore}
 */
function createFileStore({ file, onWarning } = {}) {
  if (typeof file !== 'string' || file.trim() === '') {
    throw new TypeError('createFileStore requires { file }');
  }
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });

  /** @type {Record<string, Record<string, any>>} */
  let data = {};
  try {
    if (fs.existsSync(target)) {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (parsed && typeof parsed === 'object') data = parsed;
    }
  } catch (err) {
    if (typeof onWarning === 'function') onWarning(`Automation store could not read ${target}: ${err.message}`);
    data = {};
  }

  function persist() {
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(temp, target);
  }

  const bucket = (collection) => {
    if (!data[collection] || typeof data[collection] !== 'object') data[collection] = {};
    return data[collection];
  };

  return attachPush({
    kind: 'file',
    file: target,
    get: (collection, key) => {
      const value = bucket(collection)[key];
      return value === undefined ? null : clone(value);
    },
    set: (collection, key, value) => { bucket(collection)[key] = clone(value); persist(); },
    delete: (collection, key) => {
      if (Object.prototype.hasOwnProperty.call(bucket(collection), key)) {
        delete bucket(collection)[key];
        persist();
      }
    },
    list: (collection) => Object.entries(bucket(collection)).map(([key, value]) => ({ key, value: clone(value) })),
    clear: (collection) => { data[collection] = {}; persist(); },
    async close() {},
  });
}

/**
 * Creates a MongoDB-backed store using an existing `Db` instance.
 *
 * Documents are `{_id: key, value}` inside one collection per domain.
 *
 * @param {object} options
 * @param {{ collection: Function }} options.db  A MongoDB `Db` (or anything with `collection()`).
 * @param {string} [options.prefix='kaisha']
 * @returns {AutomationStore}
 */
function createMongoStore({ db, prefix = 'kaisha' } = {}) {
  if (!db || typeof db.collection !== 'function') {
    throw new TypeError('createMongoStore requires a MongoDB db with collection()');
  }

  /** @param {string} collection */
  const coll = (collection) => db.collection(`${prefix}_${collection}`);

  return attachPush({
    kind: 'mongodb',
    async get(collection, key) {
      const doc = await coll(collection).findOne({ _id: key });
      return doc ? clone(doc.value) : null;
    },
    async set(collection, key, value) {
      await coll(collection).updateOne(
        { _id: key },
        { $set: { _id: key, value: clone(value), updatedAt: new Date() } },
        { upsert: true },
      );
    },
    async delete(collection, key) {
      await coll(collection).deleteOne({ _id: key });
    },
    async list(collection) {
      const docs = await coll(collection).find({}).toArray();
      return docs.map((doc) => ({ key: doc._id, value: clone(doc.value) }));
    },
    async clear(collection) {
      await coll(collection).deleteMany({});
    },
    async close() {},
  });
}

/**
 * Adapts any store whose methods may return promises into one whose `get`,
 * `set`, `delete`, `list` and `clear` are always awaited by the caller.
 *
 * The manager calls `await store.get(...)` unconditionally, which works for both
 * synchronous and asynchronous adapters, so no wrapper is required — this helper
 * exists so tests can build a deliberately asynchronous store.
 *
 * @param {AutomationStore} base
 * @returns {AutomationStore}
 */
function createAsyncStore(base) {
  return attachPush({
    kind: `${base.kind}-async`,
    push: base.push,
    get: async (collection, key) => base.get(collection, key),
    set: async (collection, key, value) => base.set(collection, key, value),
    delete: async (collection, key) => base.delete(collection, key),
    list: async (collection) => base.list(collection),
    clear: async (collection) => base.clear(collection),
    close: async () => { if (typeof base.close === 'function') await base.close(); },
  });
}

module.exports = {
  attachPush,
  createMemoryStore,
  createFileStore,
  createMongoStore,
  createAsyncStore,
};
