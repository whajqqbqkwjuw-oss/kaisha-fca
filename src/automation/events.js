'use strict';

/**
 * @module automation/events
 * @description Adapts the client handed to the automation manager so handlers
 * receive complete event payloads and use overlap-safe typing and reconnect.
 */

const NAME_TTL_MS = 60 * 60 * 1000;
const NAME_CACHE_LIMIT = 500;
const MAX_NAMES_PER_EVENT = 5;
const RECONNECT_GRACE_MS = 35_000;

const MEMBERSHIP_ID_FIELDS = Object.freeze({
  'participant:join': 'addedIDs',
  'participant:leave': 'removedIDs',
});
const ADMIN_EVENTS = new Set(['admin:promote', 'admin:demote']);
const GROUP_EVENTS = new Set(['group:name', 'group:photo', 'group:emoji', 'theme:change']);

/**
 * Builds a cached user-name lookup. Lookup failures resolve to ''.
 *
 * @param {object} api
 * @param {object} logger
 * @param {() => number} [now]
 * @returns {(userID: string) => Promise<string>}
 */
function createNameResolver(api, logger, now = Date.now) {
  const cache = new Map();

  return function resolveName(userID) {
    if (!userID || !api || typeof api.fetchUserInfo !== 'function') return Promise.resolve('');
    const key = String(userID);
    const hit = cache.get(key);
    if (hit && hit.expiresAt > now()) return hit.name;

    const name = Promise.resolve()
      .then(() => api.fetchUserInfo(key))
      .then((info) => String((info && info.name) || ''))
      .catch((err) => {
        logger.debug(`automation: name lookup failed for ${key}: ${err.message}`);
        return '';
      });

    cache.delete(key);
    cache.set(key, { name, expiresAt: now() + NAME_TTL_MS });
    if (cache.size > NAME_CACHE_LIMIT) cache.delete(cache.keys().next().value);
    return name;
  };
}

/**
 * @param {string} eventName
 * @returns {boolean} true when payloads of this event need completing
 */
function needsNormalization(eventName) {
  return Boolean(MEMBERSHIP_ID_FIELDS[eventName])
    || ADMIN_EVENTS.has(eventName)
    || GROUP_EVENTS.has(eventName)
    || ['message', 'message:seen', 'nickname:change', 'presence'].includes(eventName);
}

/**
 * Returns a completed copy of a listener payload.
 *
 * @param {string} eventName
 * @param {unknown} payload
 * @param {(userID: string) => Promise<string>} resolveName
 * @returns {Promise<unknown>}
 */
async function normalizeAutomationEvent(eventName, payload, resolveName) {
  if (!payload || typeof payload !== 'object') return payload;
  const type = payload.type || eventName;

  const idField = MEMBERSHIP_ID_FIELDS[eventName];
  if (idField) {
    const ids = Array.isArray(payload[idField]) ? payload[idField].filter(Boolean) : [];
    const names = (await Promise.all(ids.slice(0, MAX_NAMES_PER_EVENT).map(resolveName))).filter(Boolean);
    return {
      ...payload,
      type,
      isGroup: true,
      senderID: ids[0] || payload.senderID || payload.actorID,
      senderName: payload.senderName || names.join(', ') || 'member',
    };
  }

  if (ADMIN_EVENTS.has(eventName) || eventName === 'nickname:change') {
    const senderID = payload.targetID || payload.senderID;
    const senderName = payload.senderName || await resolveName(senderID);
    const completed = { ...payload, type, senderID, senderName };
    if (ADMIN_EVENTS.has(eventName)) completed.isGroup = true;
    return completed;
  }

  if (GROUP_EVENTS.has(eventName)) return { ...payload, type, isGroup: true };

  if (eventName === 'presence') {
    return { ...payload, type, status: payload.status || (payload.isActive ? 'active' : 'inactive') };
  }

  if (eventName === 'message:seen') {
    return { ...payload, type, senderID: payload.senderID || payload.readerID };
  }

  if (eventName === 'message' && !payload.senderName) {
    const senderName = await resolveName(payload.senderID);
    return senderName ? { ...payload, senderName } : payload;
  }

  return payload;
}

/**
 * Typing API that only stops the indicator when the last overlapping request
 * for a thread ends.
 *
 * @param {object} api
 * @returns {object}
 */
function createTypingApi(api) {
  if (!api || typeof api.startTyping !== 'function' || typeof api.stopTyping !== 'function') return api;
  const active = new Map();

  return Object.create(api, {
    startTyping: {
      enumerable: true,
      value: async (threadID, isGroup) => {
        await api.startTyping(threadID, isGroup);
        active.set(threadID, (active.get(threadID) || 0) + 1);
      },
    },
    stopTyping: {
      enumerable: true,
      value: async (threadID, isGroup) => {
        const remaining = (active.get(threadID) || 0) - 1;
        if (remaining > 0) {
          active.set(threadID, remaining);
          return;
        }
        active.delete(threadID);
        await api.stopTyping(threadID, isGroup);
      },
    },
  });
}

/**
 * Gives the MQTT transport time to reconnect by itself before forcing a full
 * reconnect, and never runs two forced reconnects at once.
 *
 * @param {object} client
 * @param {number} [graceMs]
 * @returns {() => Promise<void>}
 */
function createGracefulReconnect(client, graceMs = RECONNECT_GRACE_MS) {
  let pending = null;

  async function run() {
    if (typeof client.isConnected === 'function') {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      if (client.isConnected()) return;
    }
    await client.reconnect();
  }

  return () => {
    if (!pending) pending = run().finally(() => { pending = null; });
    return pending;
  };
}

/**
 * @param {object} client
 * @param {object} logger
 * @returns {object} view of the client for the automation manager
 */
function createAutomationClient(client, logger) {
  const source = client.events;
  const resolveName = createNameResolver(client.api, logger);
  const wrappers = new Map();

  const events = {
    on(eventName, listener) {
      if (!needsNormalization(eventName)) {
        source.on(eventName, listener);
        return events;
      }
      const wrapper = (payload) => {
        normalizeAutomationEvent(eventName, payload, resolveName)
          .then((completed) => {
            const current = wrappers.get(listener);
            if (current && current.get(eventName) === wrapper) listener(completed);
          })
          .catch((err) => logger.warn(`automation: could not prepare ${eventName}: ${err.message}`));
      };
      if (!wrappers.has(listener)) wrappers.set(listener, new Map());
      wrappers.get(listener).set(eventName, wrapper);
      source.on(eventName, wrapper);
      return events;
    },
    off(eventName, listener) {
      const byEvent = wrappers.get(listener);
      const wrapper = byEvent && byEvent.get(eventName);
      if (byEvent) {
        byEvent.delete(eventName);
        if (byEvent.size === 0) wrappers.delete(listener);
      }
      const target = wrapper || listener;
      if (typeof source.off === 'function') source.off(eventName, target);
      else if (typeof source.removeListener === 'function') source.removeListener(eventName, target);
      return events;
    },
    emit: (...args) => source.emit(...args),
  };

  const overrides = { events: { enumerable: true, value: events } };
  if (client.api) overrides.api = { enumerable: true, value: createTypingApi(client.api) };
  if (typeof client.reconnect === 'function') {
    overrides.reconnect = { enumerable: true, value: createGracefulReconnect(client) };
  }
  return Object.create(client, overrides);
}

module.exports = {
  createAutomationClient,
  createGracefulReconnect,
  createNameResolver,
  createTypingApi,
  normalizeAutomationEvent,
};
