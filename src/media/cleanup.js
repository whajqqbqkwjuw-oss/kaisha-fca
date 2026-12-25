'use strict';

/**
 * @module media/cleanup
 * @description Temporary-file store for the media pipeline.
 *
 * Uploads that come from a stream, a URL or a large buffer are spooled to disk
 * so a 25 MiB video never has to sit in memory. Every spooled file is registered
 * here and removed:
 *
 *   - when the caller releases it (`release()`),
 *   - when the pipeline finishes with it (`cleanupAll()` on the store),
 *   - when the process exits (synchronous `exit` hook).
 *
 * The store never installs SIGINT/SIGTERM handlers unless asked
 * (`installSignalHandlers: true`), because a library must not silently change
 * how its host process handles signals. Signal handlers that are installed
 * remove the files and then re-raise the signal with the default disposition.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

let exitHookInstalled = false;
/** @type {Set<ReturnType<typeof createTempStore>>} */
const liveStores = new Set();

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const store of liveStores) store.cleanupAllSync();
  });
}

/**
 * @typedef {object} TempStore
 * @property {() => string} directory   Created temp directory.
 * @property {(prefix?: string) => string} createPath  Reserve a unique path.
 * @property {(filePath: string) => void} track        Register an external file for cleanup.
 * @property {(filePath: string) => void} release      Remove one tracked file now (idempotent, never touches untracked paths).
 * @property {() => void} cleanupAll      Remove every tracked file and the directory.
 * @property {() => void} cleanupAllSync  Same, synchronous (used on exit).
 * @property {() => string[]} list        Currently tracked paths.
 */

/**
 * Creates a temp store.
 *
 * @param {object} [options={}]
 * @param {string} [options.directory]              Use this directory instead of a fresh one.
 * @param {boolean} [options.installSignalHandlers] Clean up on SIGINT/SIGTERM too.
 * @returns {TempStore}
 */
function createTempStore({ directory, installSignalHandlers = false } = {}) {
  const root = directory
    ? path.resolve(directory)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-media-'));
  if (directory) fs.mkdirSync(root, { recursive: true });

  /** @type {Set<string>} */
  const tracked = new Set();
  let disposed = false;

  installExitHook();

  function createPath(prefix = 'media') {
    const safePrefix = String(prefix).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40) || 'media';
    return path.join(root, `${safePrefix}-${crypto.randomBytes(8).toString('hex')}`);
  }

  function track(filePath) {
    if (disposed) return;
    tracked.add(path.resolve(filePath));
  }

  function release(filePath) {
    const resolved = path.resolve(filePath);
    // Only files the store reserved or was explicitly asked to track are ever
    // removed. Releasing an unknown path must not delete a caller-owned file.
    if (!tracked.delete(resolved)) return;
    try {
      fs.unlinkSync(resolved);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Cleanup must never mask the original error; nothing else to do here.
      }
    }
  }

  function cleanupAllSync() {
    for (const filePath of [...tracked]) {
      tracked.delete(filePath);
      try {
        fs.unlinkSync(filePath);
      } catch {
        // ignore: a file that is already gone needs no cleanup
      }
    }
    if (!directory) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }

  const signalHandlers = {};

  /**
   * Removes every tracked file and the store directory. Safe to call twice.
   * @returns {Promise<void>}
   */
  async function cleanupAll() {
    cleanupAllSync();
    if (signalHandlers.SIGINT) process.removeListener('SIGINT', signalHandlers.SIGINT);
    if (signalHandlers.SIGTERM) process.removeListener('SIGTERM', signalHandlers.SIGTERM);
    liveStores.delete(store);
    disposed = true;
  }

  if (installSignalHandlers) {
    const handler = (signal) => {
      cleanupAllSync();
      liveStores.delete(store);
      process.removeListener(signal, handler);
      // Re-raise with the default disposition so the host process still exits.
      process.kill(process.pid, signal);
    };
    signalHandlers.SIGINT = () => handler('SIGINT');
    signalHandlers.SIGTERM = () => handler('SIGTERM');
    process.once('SIGINT', signalHandlers.SIGINT);
    process.once('SIGTERM', signalHandlers.SIGTERM);
  }

  const store = {
    directory: () => root,
    createPath,
    track,
    release,
    cleanupAll,
    cleanupAllSync,
    list: () => [...tracked],
  };
  liveStores.add(store);
  return store;
}

module.exports = { createTempStore };
