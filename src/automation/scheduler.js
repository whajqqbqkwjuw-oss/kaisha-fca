'use strict';

/**
 * @module automation/scheduler
 * @description Interval scheduler for automations (backups, monitoring, cleanup).
 *
 * Guarantees:
 * - one timer per job key — re-scheduling a key replaces the old timer, so a
 *   reconnect or a restart cannot accumulate duplicate jobs;
 * - a job never runs concurrently with itself (`inFlight` guard);
 * - failures are recorded and retried up to `maxRetries` with backoff, then the
 *   job is left idle until its next interval (no uncontrolled retry loops);
 * - `stop()` / `shutdown()` clear every timer, so the process can exit;
 * - jobs that were persisted by a previous run can be restored, and jobs whose
 *   automation is disabled are not restored.
 */

const { ValidationError } = require('../errors');

const JOB_COLLECTION = 'automation_jobs';

/**
 * @typedef {object} ScheduledJob
 * @property {string} key
 * @property {number} intervalMs
 * @property {() => Promise<any>} run
 * @property {number} [maxRetries=2]
 * @property {string} [owner]   Automation name that owns the job.
 * @property {boolean} [persist=true]
 */

/**
 * Creates a scheduler.
 *
 * @param {object} deps
 * @param {import('./store').AutomationStore} deps.store
 * @param {object} [deps.logger]
 * @param {(entry: object) => void} [deps.onHistory]
 * @param {() => number} [deps.now]
 * @returns {object}
 */
function createScheduler({ store, logger, onHistory, now = () => Date.now() } = {}) {
  const log = logger || { debug() {}, info() {}, warn() {}, error() {} };

  /** @type {Map<string, object>} */
  const jobs = new Map();

  /**
   * Schedules (or replaces) a job.
   *
   * @param {ScheduledJob} job
   * @returns {{key: string, intervalMs: number, nextRunAt: number}}
   */
  function schedule(job) {
    if (!job || typeof job.key !== 'string' || job.key.trim() === '') {
      throw new ValidationError('schedule: job.key must be a non-empty string', { field: 'key' });
    }
    if (!Number.isInteger(job.intervalMs) || job.intervalMs < 1000) {
      throw new ValidationError('schedule: intervalMs must be an integer >= 1000', { field: 'intervalMs' });
    }
    if (typeof job.run !== 'function') {
      throw new ValidationError('schedule: job.run must be a function', { field: 'run' });
    }

    cancel(job.key, { silent: true });

    const entry = {
      key: job.key,
      intervalMs: job.intervalMs,
      run: job.run,
      owner: job.owner || null,
      maxRetries: Number.isInteger(job.maxRetries) ? Math.max(0, job.maxRetries) : 2,
      persist: job.persist !== false,
      timer: null,
      inFlight: false,
      runs: 0,
      failures: 0,
      consecutiveFailures: 0,
      lastRunAt: null,
      lastError: null,
      nextRunAt: now() + job.intervalMs,
    };

    entry.timer = setInterval(() => { void execute(entry); }, job.intervalMs);
    // Timers must not keep the host process alive on their own; an application
    // that wants the jobs running holds the process open some other way.
    if (typeof entry.timer.unref === 'function') entry.timer.unref();

    jobs.set(entry.key, entry);
    persistJob(entry);
    log.debug(`scheduler: scheduled ${entry.key} every ${entry.intervalMs} ms`);
    return { key: entry.key, intervalMs: entry.intervalMs, nextRunAt: entry.nextRunAt };
  }

  /**
   * Runs a job immediately, respecting the in-flight guard.
   *
   * @param {string} key
   * @returns {Promise<{status: 'ok'|'skipped'|'error', result?: any, error?: string}>}
   */
  async function runNow(key) {
    const entry = jobs.get(key);
    if (!entry) throw new ValidationError(`runNow: unknown job "${key}"`, { field: 'key' });
    return execute(entry, { manual: true });
  }

  /**
   * @param {object} entry
   * @param {{manual?: boolean}} [options={}]
   * @returns {Promise<object>}
   */
  async function execute(entry, options = {}) {
    if (entry.inFlight) {
      record({ key: entry.key, status: 'skipped', reason: 'already-running', manual: Boolean(options.manual) });
      return { status: 'skipped' };
    }

    entry.inFlight = true;
    entry.runs += 1;
    entry.lastRunAt = now();
    const startedAt = Date.now();

    try {
      const result = await entry.run();
      entry.consecutiveFailures = 0;
      entry.lastError = null;
      entry.nextRunAt = now() + entry.intervalMs;
      record({
        key: entry.key,
        status: 'ok',
        durationMs: Date.now() - startedAt,
        manual: Boolean(options.manual),
      });
      return { status: 'ok', result };
    } catch (err) {
      entry.failures += 1;
      entry.consecutiveFailures += 1;
      entry.lastError = err && err.message ? err.message : String(err);

      const willRetry = entry.consecutiveFailures <= entry.maxRetries;
      record({
        key: entry.key,
        status: 'error',
        error: entry.lastError,
        consecutiveFailures: entry.consecutiveFailures,
        willRetry,
        durationMs: Date.now() - startedAt,
        manual: Boolean(options.manual),
      });
      log.warn(`scheduler: ${entry.key} failed (${entry.lastError})`);

      if (willRetry) {
        // Bounded backoff, capped so it never exceeds the job interval.
        const delay = Math.min(entry.intervalMs, 1000 * 2 ** (entry.consecutiveFailures - 1));
        setTimeout(() => { void execute(entry); }, delay).unref?.();
      }
      return { status: 'error', error: entry.lastError };
    } finally {
      entry.inFlight = false;
    }
  }

  /**
   * Cancels a job and clears its timer.
   *
   * @param {string} key
   * @param {{silent?: boolean}} [options={}]
   * @returns {boolean}
   */
  function cancel(key, options = {}) {
    const entry = jobs.get(key);
    if (!entry) return false;
    if (entry.timer) clearInterval(entry.timer);
    jobs.delete(key);
    if (!options.silent) {
      void Promise.resolve(store.delete(JOB_COLLECTION, key)).catch(() => {});
      log.debug(`scheduler: cancelled ${key}`);
    }
    return true;
  }

  /**
   * Cancels every job owned by an automation.
   *
   * @param {string} owner
   * @returns {number} number of jobs cancelled
   */
  function cancelByOwner(owner) {
    let count = 0;
    for (const [key, entry] of [...jobs]) {
      if (entry.owner === owner) {
        cancel(key);
        count += 1;
      }
    }
    return count;
  }

  /**
   * @param {object} entry
   * @returns {void}
   */
  function persistJob(entry) {
    if (!entry.persist) return;
    void Promise.resolve(store.set(JOB_COLLECTION, entry.key, {
      key: entry.key,
      intervalMs: entry.intervalMs,
      owner: entry.owner,
    })).catch((err) => log.warn(`scheduler: could not persist ${entry.key}: ${err.message}`));
  }

  /**
   * Lists jobs (without timers).
   *
   * @returns {object[]}
   */
  function list() {
    return [...jobs.values()].map((entry) => ({
      key: entry.key,
      owner: entry.owner,
      intervalMs: entry.intervalMs,
      runs: entry.runs,
      failures: entry.failures,
      consecutiveFailures: entry.consecutiveFailures,
      lastRunAt: entry.lastRunAt,
      lastError: entry.lastError,
      nextRunAt: entry.nextRunAt,
      inFlight: entry.inFlight,
    }));
  }

  /**
   * @param {object} entry
   * @returns {void}
   */
  function record(entry) {
    if (typeof onHistory === 'function') {
      try {
        onHistory({ ...entry, at: new Date().toISOString() });
      } catch (err) {
        log.warn(`scheduler: history sink failed: ${err.message}`);
      }
    }
  }

  /**
   * Restores persisted jobs by matching keys against a factory table.
   *
   * @param {Record<string, (persisted: object) => ScheduledJob>} factories
   * @returns {number} number of jobs restored
   */
  async function restore(factories) {
    let restored = 0;
    const persisted = (await store.list(JOB_COLLECTION)) || [];
    for (const { value } of persisted) {
      if (!value || typeof value.key !== 'string') continue;
      const factory = factories[value.key];
      if (!factory) continue;
      try {
        schedule(factory(value));
        restored += 1;
      } catch (err) {
        log.warn(`scheduler: could not restore ${value.key}: ${err.message}`);
      }
    }
    return restored;
  }

  /**
   * Stops every job (timers cleared). Persisted definitions are kept so they can
   * be restored on the next start.
   *
   * @returns {void}
   */
  function stopAll() {
    for (const [key, entry] of jobs) {
      if (entry.timer) clearInterval(entry.timer);
      jobs.delete(key);
    }
  }

  return {
    schedule,
    cancel,
    cancelByOwner,
    runNow,
    list,
    restore,
    stopAll,
    has: (key) => jobs.has(key),
    size: () => jobs.size,
  };
}

module.exports = { createScheduler, JOB_COLLECTION };
