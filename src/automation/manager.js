'use strict';

/**
 * @module automation/manager
 * @description Lifecycle owner for every automation.
 *
 * Responsibilities:
 * - keep per-automation state (`enabled`, `config`, counters) and persist it,
 *   so a restart restores exactly the automations that were on;
 * - attach exactly one listener per (automation, event) and detach it again on
 *   disable — enabling twice or reconnecting never duplicates listeners;
 * - schedule interval work through the scheduler, one job per automation;
 * - isolate failures: a throwing handler is recorded and reported, and the
 *   other automations keep running;
 * - prevent duplicate execution: event handlers de-duplicate by message id and
 *   scheduled jobs never overlap with themselves;
 * - keep a bounded execution history per automation.
 *
 * The manager never talks to Facebook directly; handlers act through the public
 * API and the existing event emitter.
 */

const { createScheduler } = require('./scheduler');
const { listDefinitions, getDefinition } = require('./registry');
const { ValidationError, NotFoundError, NotSupportedError } = require('../errors');

const SETTINGS_COLLECTION = 'automation_settings';
const HISTORY_COLLECTION = 'automation_history';
const STATE_COLLECTION = 'automation_state';

const DEFAULT_MAX_HISTORY = 500;
const DEDUPE_LIMIT = 500;

/** @param {unknown} value @returns {boolean} */
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Validates configuration against the definition's defaults: unknown keys are
 * rejected (typos must not be silently ignored) and values must keep the
 * default's shape.
 *
 * @param {object} definition
 * @param {object} config
 * @returns {object} normalised config
 */
function validateConfig(definition, config) {
  if (!isPlainObject(config)) {
    throw new ValidationError(`${definition.name}: config must be an object`, { field: 'config' });
  }
  const defaults = definition.defaultConfig || {};
  const result = {};
  for (const [key, value] of Object.entries(config)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) {
      throw new ValidationError(
        `${definition.name}: unknown option "${key}" (allowed: ${Object.keys(defaults).join(', ') || 'none'})`,
        { field: key },
      );
    }
    const expected = defaults[key];
    if (expected === null) {
      result[key] = value;
      continue;
    }
    if (Array.isArray(expected) && !Array.isArray(value)) {
      throw new ValidationError(`${definition.name}: "${key}" must be an array`, { field: key });
    }
    if (typeof expected === 'string' && typeof value !== 'string') {
      throw new ValidationError(`${definition.name}: "${key}" must be a string`, { field: key });
    }
    if (typeof expected === 'number' && (typeof value !== 'number' || Number.isNaN(value))) {
      throw new ValidationError(`${definition.name}: "${key}" must be a number`, { field: key });
    }
    if (typeof expected === 'boolean' && typeof value !== 'boolean') {
      throw new ValidationError(`${definition.name}: "${key}" must be a boolean`, { field: key });
    }
    result[key] = value;
  }
  return result;
}

/**
 * Merges configuration layers over a definition's defaults, keeping only keys the
 * definition declares. A stored key that no longer exists (after an upgrade) is
 * dropped instead of lingering invisibly.
 *
 * @param {object} definition
 * @param {...object} layers
 * @returns {object}
 */
function mergeConfig(definition, ...layers) {
  const defaults = definition.defaultConfig || {};
  const merged = { ...defaults };
  for (const layer of layers) {
    if (!isPlainObject(layer)) continue;
    for (const key of Object.keys(defaults)) {
      if (Object.prototype.hasOwnProperty.call(layer, key)) merged[key] = layer[key];
    }
  }
  return merged;
}

/**
 * Creates the automation manager.
 *
 * @param {object} deps
 * @param {object} deps.client            Kaisha client (`events`, `api`, `groups`, `listen`, `isConnected`, `session`)
 * @param {import('./store').AutomationStore} deps.store
 * @param {object} [deps.backup]          backup service (`createBackupService`)
 * @param {object} [deps.scheduler]       pre-built scheduler
 * @param {object} [deps.logger]
 * @param {(notification: object) => void} [deps.onNotification] sink for notifications
 * @param {(event: string, payload: object) => void} [deps.onEvent] extra event hook
 * @param {() => number} [deps.now]
 * @param {number} [deps.maxHistory=500]
 * @returns {object} automation manager
 */
function createAutomationManager(deps = {}) {
  const { client, store, backup, logger, onNotification, onEvent, now = () => Date.now() } = deps;
  if (!client || !client.events || typeof client.events.on !== 'function') {
    throw new ValidationError('createAutomationManager requires a client with an event emitter', { field: 'client' });
  }
  if (!store || typeof store.get !== 'function') {
    throw new ValidationError('createAutomationManager requires a store', { field: 'store' });
  }

  const log = logger || { debug() {}, info() {}, warn() {}, error() {} };
  const maxHistory = Number.isInteger(deps.maxHistory) ? deps.maxHistory : DEFAULT_MAX_HISTORY;

  /**
   * @typedef {object} AutomationSettings
   * @property {boolean} enabled
   * @property {object} config
   * @property {string|null} updatedAt
   * @property {number} runCount
   * @property {number} failureCount
   * @property {number|null} lastRunAt
   * @property {string|null} lastError
   */

  /** @type {Map<string, AutomationSettings>} */
  const settings = new Map();
  /** @type {Map<string, Array<{event: string, handler: Function}>>} */
  const listeners = new Map();
  /** @type {Map<string, Map<string, any>>} */
  const memories = new Map();
  /** @type {Map<string, Map<string, number>>} */
  const dedupe = new Map();
  /** @type {Map<string, object>} latest settings snapshot waiting to be written */
  const pendingWrites = new Map();
  /** @type {Map<string, Promise<void>>} in-flight write per automation */
  const drainTasks = new Map();
  let flushTimer = null;
  let shuttingDown = false;
  let reconnectAttempt = 0;

  const scheduler = deps.scheduler || createScheduler({
    store,
    logger: log,
    onHistory: (entry) => { void recordHistory(entry); },
    now,
  });

  // ── internal helpers ──────────────────────────────────────────────────────

  /** @param {string} name @returns {AutomationSettings} */
  function ensureSettings(name) {
    const definition = getDefinition(name);
    if (!definition) throw new NotFoundError(`Unknown automation "${name}"`);
    if (!settings.has(name)) {
      settings.set(name, {
        enabled: false,
        config: JSON.parse(JSON.stringify(definition.defaultConfig || {})),
        updatedAt: null,
        runCount: 0,
        failureCount: 0,
        lastRunAt: null,
        lastError: null,
      });
    }
    return settings.get(name);
  }

  /** @param {string} name @returns {Map<string, any>} */
  function memory(name) {
    if (!memories.has(name)) memories.set(name, new Map());
    return memories.get(name);
  }

  /**
   * @param {object} entry
   * @returns {Promise<void>}
   */
  async function recordHistory(entry) {
    if (!entry || typeof entry !== 'object') return;
    try {
      await store.push(HISTORY_COLLECTION, { at: new Date(now()).toISOString(), ...entry }, { max: maxHistory });
    } catch (err) {
      log.warn(`automation: could not persist history: ${err.message}`);
    }
  }

  /**
   * Persists the current settings snapshot.
   *
   * Writes for one automation are serialised and coalesced: the newest snapshot
   * always wins, so a rapid enable/configure/disable sequence cannot end with an
   * older state on disk after a restart.
   *
   * @param {string} name
   */
  function persistSettings(name) {
    const value = settings.get(name);
    if (!value) return;
    pendingWrites.set(name, JSON.parse(JSON.stringify(value)));
    void drainSettings(name);
  }

  /**
   * @param {string} name
   * @returns {Promise<void>}
   */
  function drainSettings(name) {
    if (drainTasks.has(name)) return drainTasks.get(name);
    const task = (async () => {
      try {
        while (pendingWrites.has(name)) {
          const snapshot = pendingWrites.get(name);
          pendingWrites.delete(name);
          await store.set(SETTINGS_COLLECTION, name, snapshot);
        }
      } catch (err) {
        log.warn(`automation: could not persist settings for ${name}: ${err.message}`);
      }
    })().finally(() => {
      drainTasks.delete(name);
    });
    drainTasks.set(name, task);
    return task;
  }

  /**
   * Waits until every queued settings write has been flushed.
   *
   * @returns {Promise<void>}
   */
  async function flushSettings() {
    while (pendingWrites.size > 0 || drainTasks.size > 0) {
      const running = [...drainTasks.values()];
      const queued = [...pendingWrites.keys()]
        .filter((name) => !drainTasks.has(name))
        .map((name) => drainSettings(name));
      await Promise.all([...running, ...queued]);
    }
  }

  /** Persists the in-memory scratch state of enabled automations (debounced). */
  function scheduleMemoryFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushMemories();
    }, 250);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  /** @returns {Promise<void>} */
  async function flushMemories() {
    for (const [name, map] of memories) {
      if (map.size === 0) continue;
      try {
        await store.set(STATE_COLLECTION, name, Object.fromEntries(map));
      } catch (err) {
        log.warn(`automation: could not persist state for ${name}: ${err.message}`);
      }
    }
  }

  /**
   * Builds the context handed to a handler.
   *
   * @param {string} name
   * @returns {object}
   */
  function createContext(name) {
    const entry = ensureSettings(name);
    const map = memory(name);
    return {
      config: entry.config,
      api: client.api || client,
      client,
      groups: client.groups || null,
      backup: backup || null,
      sessionUserID: client.session && client.session.data ? client.session.data.userID : null,
      logger: log,
      now,
      store,
      state: {
        get: (key) => map.get(key),
        set: (key, value) => {
          map.set(key, value);
          scheduleMemoryFlush();
        },
        delete: (key) => map.delete(key),
        clear: () => map.clear(),
        keys: () => [...map.keys()],
      },
      emit: (event, payload) => {
        try {
          client.events.emit(event, payload);
        } catch (err) {
          log.warn(`automation: ${name} emit(${event}) failed: ${err.message}`);
        }
        if (typeof onEvent === 'function') {
          try {
            onEvent(event, payload);
          } catch (err) {
            log.warn(`automation: onEvent hook failed: ${err.message}`);
          }
        }
      },
      notify: (notification) => notify({ automation: name, ...notification }),
    };
  }

  /**
   * Delivers a notification to the configured sink. Notifications are data, not
   * messages: an application decides where they go (admin chat, log, webhook).
   *
   * @param {object} notification
   */
  function notify(notification) {
    const payload = { ...notification, at: new Date(now()).toISOString() };
    log.info(`automation notification [${payload.automation}] ${payload.title || payload.level || ''}: ${payload.body || ''}`);
    if (typeof onNotification === 'function') {
      try {
        const result = onNotification(payload);
        if (result && typeof result.catch === 'function') {
          result.catch((err) => log.warn(`automation: notification sink failed: ${err.message}`));
        }
      } catch (err) {
        log.warn(`automation: notification sink failed: ${err.message}`);
      }
    }
    try {
      client.events.emit('automation:notification', payload);
    } catch (err) {
      log.warn(`automation: could not emit automation:notification: ${err.message}`);
    }
  }

  /** @param {string} name */
  function attach(name) {
    const definition = getDefinition(name);
    if (!definition) return;
    // A shutdown that lands mid-init must win: never attach after the client has
    // been disconnected, or the listener would outlive its session.
    if (shuttingDown) return;
    if (listeners.has(name)) return; // already attached — never duplicate

    const attached = [];
    for (const event of definition.events || []) {
      const handler = (eventPayload) => {
        void runEvent(name, event, eventPayload);
      };
      client.events.on(event, handler);
      attached.push({ event, handler });
    }
    listeners.set(name, attached);

    if (definition.schedule && definition.scheduledHandler) {
      scheduler.schedule({
        key: `automation:${name}`,
        intervalMs: definition.schedule.intervalMs,
        owner: name,
        run: () => runScheduled(name),
      });
    }
  }

  /** @param {string} name */
  function detach(name) {
    const attached = listeners.get(name);
    if (attached) {
      for (const { event, handler } of attached) {
        try {
          if (typeof client.events.off === 'function') client.events.off(event, handler);
          else if (typeof client.events.removeListener === 'function') client.events.removeListener(event, handler);
        } catch (err) {
          log.warn(`automation: could not detach ${name}/${event}: ${err.message}`);
        }
      }
      listeners.delete(name);
    }
    scheduler.cancelByOwner(name);
  }

  /**
   * @param {string} name
   * @param {string} eventName
   * @param {unknown} payload
   * @returns {Promise<void>}
   */
  async function runEvent(name, eventName, payload) {
    if (shuttingDown) return;
    const definition = getDefinition(name);
    if (!definition || typeof definition.handler !== 'function') return;
    const entry = ensureSettings(name);
    if (!entry.enabled) return;

    const event = normalizeEvent(eventName, payload);

    if (typeof definition.dedupe === 'function') {
      let key;
      try {
        key = definition.dedupe(event);
      } catch {
        key = null;
      }
      if (key != null) {
        const seen = dedupe.get(name) || new Map();
        dedupe.set(name, seen);
        const signature = String(key);
        if (seen.has(signature)) {
          await recordHistory({ automation: name, event: eventName, status: 'skipped', reason: 'duplicate', key: signature });
          return;
        }
        seen.set(signature, now());
        if (seen.size > DEDUPE_LIMIT) {
          const oldest = seen.keys().next().value;
          seen.delete(oldest);
        }
      }
    }

    if (eventName === 'disconnected') reconnectAttempt += 1;
    if (eventName === 'connected') reconnectAttempt = 0;

    const started = Date.now();
    entry.runCount += 1;
    entry.lastRunAt = now();
    try {
      const result = await definition.handler(createContext(name), event, { reconnectAttempt });
      entry.lastError = null;
      persistSettings(name);
      await recordHistory({
        automation: name,
        event: eventName,
        status: 'ok',
        durationMs: Date.now() - started,
        result: safeResult(result),
      });
    } catch (err) {
      entry.failureCount += 1;
      entry.lastError = err && err.message ? err.message : String(err);
      persistSettings(name);
      log.warn(`automation: ${name} failed on ${eventName}: ${entry.lastError}`);
      await recordHistory({
        automation: name,
        event: eventName,
        status: 'error',
        durationMs: Date.now() - started,
        error: entry.lastError,
        code: err && err.code ? err.code : null,
      });
      notify({
        automation: name,
        level: 'error',
        title: `${name} failed`,
        body: entry.lastError,
      });
    }
  }

  /**
   * @param {string} name
   * @returns {Promise<{status: string, result?: any, error?: string}>}
   */
  async function runScheduled(name) {
    const definition = getDefinition(name);
    const entry = ensureSettings(name);
    if (!definition || !entry.enabled || typeof definition.scheduledHandler !== 'function') {
      return { status: 'skipped', reason: 'disabled' };
    }
    const started = Date.now();
    entry.runCount += 1;
    entry.lastRunAt = now();
    try {
      const result = await definition.scheduledHandler(createContext(name));
      entry.lastError = null;
      persistSettings(name);
      await recordHistory({
        automation: name,
        event: 'schedule',
        status: 'ok',
        durationMs: Date.now() - started,
        result: safeResult(result),
      });
      return { status: 'ok', result };
    } catch (err) {
      entry.failureCount += 1;
      entry.lastError = err && err.message ? err.message : String(err);
      persistSettings(name);
      await recordHistory({
        automation: name,
        event: 'schedule',
        status: 'error',
        durationMs: Date.now() - started,
        error: entry.lastError,
      });
      notify({ automation: name, level: 'error', title: `${name} failed`, body: entry.lastError });
      throw err;
    }
  }

  // ── public API ────────────────────────────────────────────────────────────

  /**
   * Restores persisted settings and starts the automations that were enabled.
   *
   * @param {{ resume?: boolean }} [opts={}]
   * @returns {Promise<{restored: number, started: number}>}
   */
  async function init(opts = {}) {
    shuttingDown = false;
    let restored = 0;
    for (const definition of listDefinitions()) {
      const saved = await store.get(SETTINGS_COLLECTION, definition.name);
      if (!saved || typeof saved !== 'object') {
        ensureSettings(definition.name);
        continue;
      }
      const entry = ensureSettings(definition.name);
      entry.enabled = Boolean(saved.enabled) && definition.available !== false;
      entry.config = mergeConfig(definition, saved.config);
      entry.updatedAt = saved.updatedAt || null;
      entry.runCount = Number.isInteger(saved.runCount) ? saved.runCount : 0;
      entry.failureCount = Number.isInteger(saved.failureCount) ? saved.failureCount : 0;
      entry.lastRunAt = Number.isInteger(saved.lastRunAt) ? saved.lastRunAt : null;
      entry.lastError = saved.lastError || null;
      restored += 1;

      const scratch = await store.get(STATE_COLLECTION, definition.name);
      if (isPlainObject(scratch)) {
        const map = memory(definition.name);
        for (const [key, value] of Object.entries(scratch)) map.set(key, value);
      }
    }

    let started = 0;
    if (shuttingDown) return { restored, started };
    if (opts.resume !== false) {
      for (const definition of listDefinitions()) {
        const entry = settings.get(definition.name);
        if (entry && entry.enabled) {
          attach(definition.name);
          started += 1;
        }
      }
    }
    log.info(`automation: initialised (${restored} saved, ${started} running)`);
    return { restored, started };
  }

  /**
   * @returns {object[]} every automation with its state
   */
  function list() {
    return listDefinitions().map((definition) => describe(definition.name));
  }

  /**
   * @param {string} name
   * @returns {string[]}
   */
  function resolveNames(name) {
    if (name === 'all') return listDefinitions().map((definition) => definition.name);
    if (Array.isArray(name)) return name.map(String);
    return [String(name)];
  }

  /**
   * @param {string} name
   * @returns {object}
   */
  function describe(name) {
    const definition = getDefinition(name);
    if (!definition) throw new NotFoundError(`Unknown automation "${name}"`);
    const entry = ensureSettings(name);
    return {
      name: definition.name,
      group: definition.group,
      description: definition.description,
      available: definition.available !== false,
      unavailableReason: definition.unavailableReason || null,
      enabled: entry.enabled,
      config: entry.config,
      defaults: definition.defaultConfig || {},
      events: definition.events || [],
      schedule: definition.schedule || null,
      listening: listeners.has(name),
      runCount: entry.runCount,
      failureCount: entry.failureCount,
      lastRunAt: entry.lastRunAt,
      lastError: entry.lastError,
      updatedAt: entry.updatedAt,
    };
  }

  /**
   * @param {string} name
   * @returns {object}
   */
  function get(name) {
    return describe(name);
  }

  /**
   * @param {string|string[]} name
   * @param {object} [config]
   * @returns {object} status of the automation after the change
   */
  function enable(name, config) {
    if (name === 'all' || Array.isArray(name)) {
      // Bulk enabling skips the automations Facebook cannot support instead of
      // failing the whole request; an explicit single name still throws so the
      // caller learns why nothing happened.
      return resolveNames(name).map((item) => {
        const definition = getDefinition(item);
        if (!definition) throw new NotFoundError(`Unknown automation "${item}"`);
        if (definition.available === false) {
          return { name: item, enabled: false, skipped: 'unavailable', reason: definition.unavailableReason };
        }
        return enableOne(item, config);
      });
    }
    return enableOne(String(name), config);
  }

  /**
   * @param {string} name
   * @param {object} [config]
   * @returns {object}
   */
  function enableOne(name, config) {
    const definition = getDefinition(name);
    if (!definition) throw new NotFoundError(`Unknown automation "${name}"`);
    if (definition.available === false) {
      throw new NotSupportedError(name, {
        reason: definition.unavailableReason || 'This automation is not available on the supported surface.',
      });
    }

    const entry = ensureSettings(name);
    if (config !== undefined) {
      const patch = validateConfig(definition, config);
      entry.config = mergeConfig(definition, entry.config, patch);
    }
    entry.enabled = true;
    entry.updatedAt = new Date(now()).toISOString();
    persistSettings(name);
    attach(name);
    void recordHistory({ automation: name, event: 'enable', status: 'ok' });
    log.info(`automation: ${name} enabled`);
    return describe(name);
  }

  /**
   * @param {string|string[]} name
   * @returns {object}
   */
  function disable(name) {
    const results = resolveNames(name).map((item) => disableOne(item));
    return Array.isArray(name) || name === 'all' ? results : results[0];
  }

  /**
   * @param {string} name
   * @returns {object}
   */
  function disableOne(name) {
    const definition = getDefinition(name);
    if (!definition) throw new NotFoundError(`Unknown automation "${name}"`);
    const entry = ensureSettings(name);
    entry.enabled = false;
    entry.updatedAt = new Date(now()).toISOString();
    detach(name);
    persistSettings(name);
    void recordHistory({ automation: name, event: 'disable', status: 'ok' });
    log.info(`automation: ${name} disabled`);
    return describe(name);
  }

  /**
   * @param {string} name
   * @param {object} patch
   * @returns {object}
   */
  function configure(name, patch) {
    const definition = getDefinition(name);
    if (!definition) throw new NotFoundError(`Unknown automation "${name}"`);
    const entry = ensureSettings(name);
    const validated = validateConfig(definition, patch);
    entry.config = mergeConfig(definition, entry.config, validated);
    entry.updatedAt = new Date(now()).toISOString();
    persistSettings(name);
    void recordHistory({ automation: name, event: 'configure', status: 'ok', options: Object.keys(validated) });
    return describe(name);
  }

  /**
   * @param {object} [opts={}]
   * @param {'messenger'|'group'|'account'} [opts.group]
   * @returns {object[]}
   */
  function enableAll(opts = {}) {
    return listDefinitions()
      .filter((definition) => definition.available !== false)
      .filter((definition) => !opts.group || definition.group === opts.group)
      .map((definition) => enableOne(definition.name))
      .map((entry) => ({ name: entry.name, enabled: entry.enabled }));
  }

  /**
   * @returns {object[]}
   */
  function disableAll() {
    return listDefinitions().map((definition) => ({
      name: definition.name,
      enabled: disableOne(definition.name).enabled,
    }));
  }

  /**
   * @param {{ name?: string, limit?: number }} [opts={}]
   * @returns {Promise<object[]>} newest first
   */
  async function history(opts = {}) {
    const entries = await store.list(HISTORY_COLLECTION);
    const values = entries
      .map((entry) => entry.value || entry)
      .filter((entry) => !opts.name || entry.automation === opts.name)
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return Number.isInteger(opts.limit) ? values.slice(0, opts.limit) : values;
  }

  /**
   * @returns {object} aggregate status
   */
  function status() {
    const definitions = listDefinitions();
    const enabled = definitions.filter((definition) => ensureSettings(definition.name).enabled);
    return {
      total: definitions.length,
      enabled: enabled.length,
      available: definitions.filter((definition) => definition.available !== false).length,
      unavailable: definitions.filter((definition) => definition.available === false).map((definition) => definition.name),
      listening: listeners.size,
      jobs: scheduler.list(),
      jobCount: scheduler.size(),
      byGroup: {
        messenger: definitions.filter((definition) => definition.group === 'messenger').length,
        group: definitions.filter((definition) => definition.group === 'group').length,
        account: definitions.filter((definition) => definition.group === 'account').length,
      },
      shutdown: shuttingDown,
    };
  }

  /**
   * Detaches every listener, stops every timer and flushes state.
   *
   * @returns {Promise<void>}
   */
  async function shutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const name of [...listeners.keys()]) detach(name);
    scheduler.stopAll();
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    await flushSettings();
    await flushMemories();
    log.info('automation: shutdown complete');
  }

  /**
   * Re-registers listeners after a reconnect without duplicating them, and
   * re-creates scheduled jobs that were lost.
   *
   * @returns {object} { reattached, jobs }
   */
  function reattach() {
    let reattached = 0;
    for (const definition of listDefinitions()) {
      const entry = settings.get(definition.name);
      if (!entry || !entry.enabled) continue;
      if (!listeners.has(definition.name)) {
        attach(definition.name);
        reattached += 1;
      } else if (definition.schedule && !scheduler.has(`automation:${definition.name}`)) {
        attach(definition.name);
      }
    }
    return { reattached, jobs: scheduler.size() };
  }

  return {
    init,
    list,
    get,
    enable,
    disable,
    configure,
    status,
    enableAll,
    disableAll,
    history,
    flushSettings,
    runNow: async (name) => {
      const outcome = await scheduler.runNow(`automation:${name}`);
      // runScheduled() already reports {status, result}; flatten so callers see
      // the handler's own result once.
      if (outcome.status === 'ok' && outcome.result && typeof outcome.result === 'object'
        && outcome.result.status === 'ok' && 'result' in outcome.result) {
        return { status: 'ok', result: outcome.result.result };
      }
      return outcome;
    },
    reattach,
    shutdown,
    scheduler,
    collections: Object.freeze({ SETTINGS_COLLECTION, HISTORY_COLLECTION, STATE_COLLECTION }),
    definitions: listDefinitions,
    listenersFor: (name) => (listeners.get(name) || []).map((entry) => entry.event),
  };
}

/**
 * Normalises an emitted payload into an event object with a `type`.
 *
 * @param {string} eventName
 * @param {unknown} payload
 * @returns {object}
 */
function normalizeEvent(eventName, payload) {
  if (payload instanceof Error) {
    return { type: eventName, error: payload, message: payload.message, code: payload.code || null };
  }
  if (payload && typeof payload === 'object') {
    return payload.type ? payload : { ...payload, type: eventName };
  }
  return { type: eventName, value: payload };
}

/**
 * Keeps handler results small enough to persist.
 *
 * @param {unknown} result
 * @returns {unknown}
 */
function safeResult(result) {
  if (result === undefined) return null;
  try {
    const serialised = JSON.stringify(result);
    if (serialised && serialised.length > 2000) return { truncated: true, length: serialised.length };
    return JSON.parse(serialised);
  } catch {
    return { unserializable: true };
  }
}

module.exports = {
  createAutomationManager,
  validateConfig,
  mergeConfig,
  normalizeEvent,
  SETTINGS_COLLECTION,
  HISTORY_COLLECTION,
  STATE_COLLECTION,
};
