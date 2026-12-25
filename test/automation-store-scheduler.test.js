'use strict';

// Persistence adapters and the interval scheduler.
//
// MongoDB is exercised through a tiny in-memory stand-in that implements only
// the methods the adapter calls, so no driver and no server are involved.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  createMemoryStore,
  createFileStore,
  createMongoStore,
  createAsyncStore,
  attachPush,
} = require('../src/automation/store');
const { createScheduler, JOB_COLLECTION } = require('../src/automation/scheduler');
const { ValidationError } = require('../src/errors');
const { silentLogger, delay } = require('./helpers/automation-fixtures');

/** @returns {object} in-memory MongoDB `Db` stand-in */
function fakeDb() {
  const collections = new Map();

  function fakeCollection() {
    const docs = new Map();
    return {
      docs,
      async findOne(filter) {
        return docs.has(filter._id) ? { ...docs.get(filter._id) } : null;
      },
      async updateOne(filter, update, options = {}) {
        if (!docs.has(filter._id) && !options.upsert) return { matchedCount: 0 };
        docs.set(filter._id, { ...(docs.get(filter._id) || {}), ...update.$set });
        return { matchedCount: 1, upsertedCount: docs.has(filter._id) ? 0 : 1 };
      },
      async deleteOne(filter) {
        const existed = docs.delete(filter._id);
        return { deletedCount: existed ? 1 : 0 };
      },
      async deleteMany() {
        const count = docs.size;
        docs.clear();
        return { deletedCount: count };
      },
      find() {
        return { async toArray() { return [...docs.values()].map((doc) => ({ ...doc })); } };
      },
    };
  }

  return {
    collections,
    collection(name) {
      if (!collections.has(name)) collections.set(name, fakeCollection());
      return collections.get(name);
    },
  };
}

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-store-'));
  return path.join(dir, 'automation.json');
}

// ── stores ──────────────────────────────────────────────────────────────────

test('the memory store isolates values from the caller', async () => {
  const store = createMemoryStore();
  const value = { enabled: true, config: { reply: 'hi' } };
  store.set('automation_settings', 'autoreply', value);

  value.config.reply = 'mutated';
  assert.equal(store.get('automation_settings', 'autoreply').config.reply, 'hi');

  const read = store.get('automation_settings', 'autoreply');
  read.enabled = false;
  assert.equal(store.get('automation_settings', 'autoreply').enabled, true);

  assert.equal(store.get('automation_settings', 'missing'), null);
  store.delete('automation_settings', 'autoreply');
  assert.equal(store.get('automation_settings', 'autoreply'), null);
});

test('push appends in order and trims to the cap', async () => {
  const store = createMemoryStore();
  for (let i = 0; i < 6; i += 1) {
    await store.push('logs', { i }, { max: 3 });
  }
  const entries = store.list('logs').map((entry) => entry.value.i);
  assert.deepEqual(entries, [3, 4, 5]);
});

test('the file store persists across instances and writes atomically', async () => {
  const file = tempFile();

  const first = createFileStore({ file });
  first.set('automation_settings', 'autoread', { enabled: true, config: {} });
  assert.ok(fs.existsSync(file));
  assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')).length, 0);

  const second = createFileStore({ file });
  assert.deepEqual(second.get('automation_settings', 'autoread'), { enabled: true, config: {} });
  assert.deepEqual(second.list('automation_settings').map((entry) => entry.key), ['autoread']);
});

test('a corrupt file store is reported and does not crash the process', async () => {
  const file = tempFile();
  fs.writeFileSync(file, '{not json');

  const warnings = [];
  const store = createFileStore({ file, onWarning: (message) => warnings.push(message) });

  assert.equal(store.get('automation_settings', 'anything'), null);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not read/);

  store.set('automation_settings', 'autoread', { enabled: true });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).automation_settings.autoread.enabled, true);
});

test('the MongoDB store maps collections and values through an existing db', async () => {
  const db = fakeDb();
  const store = createMongoStore({ db, prefix: 'kaisha' });
  assert.equal(store.kind, 'mongodb');

  assert.equal(await store.get('automation_settings', 'autoread'), null);
  await store.set('automation_settings', 'autoread', { enabled: true });
  assert.deepEqual(await store.get('automation_settings', 'autoread'), { enabled: true });

  await store.set('automation_settings', 'autoread', { enabled: false });
  assert.deepEqual(await store.get('automation_settings', 'autoread'), { enabled: false });

  await store.set('automation_settings', 'autoreply', { enabled: true });
  const list = await store.list('automation_settings');
  assert.deepEqual(list.map((entry) => entry.key).sort(), ['autoread', 'autoreply']);

  assert.ok(db.collections.has('kaisha_automation_settings'));
  assert.equal(db.collections.has('automation_settings'), false, 'the prefix is applied');

  await store.delete('automation_settings', 'autoreply');
  assert.equal(await store.get('automation_settings', 'autoreply'), null);

  await store.clear('automation_settings');
  assert.deepEqual(await store.list('automation_settings'), []);
});

test('createMongoStore rejects a db without collection()', () => {
  assert.throws(() => createMongoStore({}), TypeError);
  assert.throws(() => createMongoStore({ db: {} }), TypeError);
});

test('the async wrapper keeps the same surface, including push', async () => {
  const store = createAsyncStore(createMemoryStore());
  await store.set('c', 'k', { v: 1 });
  assert.deepEqual(await store.get('c', 'k'), { v: 1 });
  await store.push('logs', { message: 'hello' });
  assert.equal((await store.list('logs')).length, 1);
  assert.equal(typeof store.kind, 'string');
});

test('attachPush can be applied to an arbitrary store', async () => {
  const base = createMemoryStore();
  const store = attachPush(Object.assign({}, base));
  await store.push('logs', { a: 1 }, { max: 1 });
  await store.push('logs', { a: 2 }, { max: 1 });
  assert.deepEqual(store.list('logs').map((entry) => entry.value.a), [2]);
});

// ── scheduler ───────────────────────────────────────────────────────────────

test('the scheduler validates jobs and keeps one timer per key', async () => {
  const store = createMemoryStore();
  const scheduler = createScheduler({ store, logger: silentLogger() });

  assert.throws(() => scheduler.schedule({ key: '', intervalMs: 1000, run() {} }), ValidationError);
  assert.throws(() => scheduler.schedule({ key: 'a', intervalMs: 10, run() {} }), ValidationError);
  assert.throws(() => scheduler.schedule({ key: 'a', intervalMs: 1000 }), ValidationError);

  scheduler.schedule({ key: 'a', intervalMs: 60000, run: async () => 1, owner: 'automation:a' });
  assert.equal(scheduler.size(), 1);
  scheduler.schedule({ key: 'a', intervalMs: 60000, run: async () => 2, owner: 'automation:a' });
  assert.equal(scheduler.size(), 1, 're-scheduling replaces the job');
  assert.equal(store.list(JOB_COLLECTION).length, 1);

  const run = await scheduler.runNow('a');
  assert.equal(run.status, 'ok');
  assert.equal(run.result, 2);

  scheduler.stopAll();
  assert.equal(scheduler.size(), 0);
  assert.equal(store.list(JOB_COLLECTION).length, 1, 'persisted definitions survive stopAll');
});

test('a job never runs concurrently with itself', async () => {
  const store = createMemoryStore();
  const scheduler = createScheduler({ store, logger: silentLogger() });

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let runs = 0;
  scheduler.schedule({
    key: 'slow',
    intervalMs: 60000,
    run: async () => {
      runs += 1;
      await gate;
      return runs;
    },
  });

  const first = scheduler.runNow('slow');
  const second = await scheduler.runNow('slow');
  assert.equal(second.status, 'skipped');

  release();
  assert.equal((await first).status, 'ok');
  assert.equal(runs, 1);

  scheduler.stopAll();
});

test('failures are recorded, retried within the limit, and never throw at the caller', async () => {
  const store = createMemoryStore();
  const history = [];
  const scheduler = createScheduler({
    store,
    logger: silentLogger(),
    onHistory: (entry) => history.push(entry),
  });

  let attempts = 0;
  scheduler.schedule({
    key: 'flaky',
    intervalMs: 60000,
    maxRetries: 0,
    run: async () => {
      attempts += 1;
      throw new Error('nope');
    },
  });

  const result = await scheduler.runNow('flaky');
  assert.equal(result.status, 'error');
  assert.match(result.error, /nope/);
  assert.equal(attempts, 1);
  assert.equal(scheduler.list()[0].failures, 1);
  assert.equal(scheduler.list()[0].lastError, 'nope');
  assert.ok(history.some((entry) => entry.status === 'error' && entry.willRetry === false));

  scheduler.stopAll();
});

test('jobs are cancelled by owner and restored from persisted definitions', async () => {
  const store = createMemoryStore();
  const scheduler = createScheduler({ store, logger: silentLogger() });

  scheduler.schedule({ key: 'automation:autoread', intervalMs: 60000, owner: 'autoread', run: async () => 1 });
  scheduler.schedule({ key: 'automation:autobackup', intervalMs: 60000, owner: 'autobackup', run: async () => 1 });

  assert.equal(scheduler.cancelByOwner('autoread'), 1);
  assert.equal(scheduler.size(), 1);

  scheduler.stopAll();
  assert.equal(scheduler.size(), 0);

  const restored = createScheduler({ store, logger: silentLogger() });
  const count = await restored.restore({
    'automation:autobackup': (persisted) => ({
      key: persisted.key,
      intervalMs: persisted.intervalMs,
      owner: persisted.owner,
      run: async () => 'restored',
    }),
    // A factory that no longer exists is skipped, not an error.
  });

  assert.equal(count, 1);
  assert.deepEqual(restored.list().map((job) => job.key), ['automation:autobackup']);
  assert.equal((await restored.runNow('automation:autobackup')).result, 'restored');
  restored.stopAll();
});

test('interval jobs fire on their own schedule', async () => {
  const store = createMemoryStore();
  const scheduler = createScheduler({ store, logger: silentLogger() });

  let runs = 0;
  scheduler.schedule({
    key: 'tick',
    intervalMs: 1000,
    run: async () => { runs += 1; },
  });

  await delay(1200);
  scheduler.stopAll();
  assert.ok(runs >= 1, 'the interval fired at least once');
});

test('unknown jobs are reported rather than silently ignored', async () => {
  const scheduler = createScheduler({ store: createMemoryStore(), logger: silentLogger() });
  await assert.rejects(() => scheduler.runNow('missing'), ValidationError);
  assert.equal(scheduler.cancel('missing'), false);
  assert.equal(scheduler.has('missing'), false);
});
