'use strict';

/**
 * Shared fixtures for the automation tests.
 *
 * Everything here is a stub: no Facebook connection is opened, no MQTT broker is
 * contacted, and no handler result is treated as a real Facebook confirmation.
 * The stubs record what an automation *asked* the public API to do, which is
 * exactly the contract the tests assert.
 */

/** @returns {object} silent logger */
function silentLogger() {
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  logger.child = () => logger;
  return logger;
}

/**
 * Minimal event emitter with listener bookkeeping, mirroring the surface the
 * automation manager uses (`on`/`off`/`emit`). A bare `EventEmitter` is avoided
 * on purpose: emitting `error` with no listener would throw and hide failures.
 *
 * @returns {object}
 */
function createTestEmitter() {
  /** @type {Map<string, Function[]>} */
  const listeners = new Map();

  return {
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
      return this;
    },
    off(event, handler) {
      const list = listeners.get(event);
      if (!list) return this;
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
      if (list.length === 0) listeners.delete(event);
      return this;
    },
    removeListener(event, handler) {
      return this.off(event, handler);
    },
    emit(event, payload) {
      const list = listeners.get(event) || [];
      for (const handler of [...list]) {
        try {
          handler(payload);
        } catch {
          // The manager must never let a listener failure escape the emitter.
        }
      }
      return list.length > 0;
    },
    count(event) {
      return (listeners.get(event) || []).length;
    },
    total() {
      let sum = 0;
      for (const list of listeners.values()) sum += list.length;
      return sum;
    },
    events() {
      return [...listeners.keys()];
    },
    clear() {
      listeners.clear();
    },
  };
}

/**
 * Builds a fake client whose API records calls.
 *
 * @param {object} [options]
 * @param {object} [options.groups]
 * @returns {{client: object, calls: object, events: object}}
 */
function createTestClient(options = {}) {
  const events = createTestEmitter();
  const calls = {
    sent: [],
    replies: [],
    reads: [],
    typing: [],
    unsent: [],
    removed: [],
    listens: 0,
    reconnects: 0,
  };

  const failOn = options.failOn || {};

  const api = {
    async sendMessage(threadID, text) {
      if (failOn.sendMessage) throw failOn.sendMessage;
      calls.sent.push({ threadID, text });
      return { messageID: `sent-${calls.sent.length}` };
    },
    async replyMessage(threadID, text, messageID) {
      if (failOn.replyMessage) throw failOn.replyMessage;
      calls.replies.push({ threadID, text, messageID });
      return { messageID: `reply-${calls.replies.length}` };
    },
    async markAsRead(threadID) {
      if (failOn.markAsRead) throw failOn.markAsRead;
      calls.reads.push(threadID);
      return { ok: true };
    },
    async startTyping(threadID, isGroup) {
      calls.typing.push({ threadID, isGroup, started: true });
    },
    async stopTyping(threadID, isGroup) {
      calls.typing.push({ threadID, isGroup, started: false });
    },
    async unsendMessage(messageID) {
      calls.unsent.push(messageID);
      return { messageID };
    },
    async removeMember(threadID, userID) {
      calls.removed.push({ threadID, userID });
      return { threadID, userID };
    },
  };

  const client = {
    events,
    api,
    groups: options.groups || null,
    session: {
      data: {
        userID: options.userID || '1',
        cookies: options.cookies || { c_user: options.userID || '1', xs: 'xs-token' },
      },
    },
    isConnected: () => (options.connected == null ? true : options.connected),
    async listen() {
      calls.listens += 1;
    },
    async reconnect() {
      calls.reconnects += 1;
    },
  };

  return { client, calls, events };
}

/**
 * A direct message event.
 *
 * @param {object} [overrides]
 * @returns {object}
 */
function messageEvent(overrides = {}) {
  return {
    type: 'message',
    threadID: 't-1',
    messageID: `m-${Math.random().toString(36).slice(2, 8)}`,
    senderID: '999',
    senderName: 'Ada',
    body: 'hello there',
    attachments: [],
    ...overrides,
  };
}

/**
 * Fake groups capability with mutable membership, backed by plain objects.
 *
 * @param {object} [state]
 * @returns {object}
 */
function createFakeGroups(state = {}) {
  const data = {
    info: {
      groupID: '123456789',
      name: 'Test Group',
      url: 'https://www.facebook.com/groups/123456789/',
      description: 'A group for tests',
      privacy: 'Private group',
      privacyDescription: 'Only members can see who is in the group',
      discoverability: 'Visible',
      memberCount: 3,
      memberCountSource: 'graphql',
    },
    members: [
      { userID: '11', name: 'Ada', url: null },
      { userID: '22', name: 'Grace', url: null },
      { userID: '33', name: 'Alan', url: null },
    ],
    ...state,
  };
  const calls = { invite: [], updateInfo: [], info: 0, members: 0 };

  return {
    data,
    calls,
    async info() {
      calls.info += 1;
      return { ...data.info };
    },
    async members(groupID, opts = {}) {
      calls.members += 1;
      return data.members.slice(0, opts.limit || 100);
    },
    async invite(groupID, userIDs) {
      calls.invite.push({ groupID, userIDs });
      return { groupID, invited: userIDs, permissionVerified: true };
    },
    async updateInfo(groupID, settings) {
      calls.updateInfo.push({ groupID, settings });
      return { groupID, name: settings.name ?? null, description: settings.description ?? null, permissionVerified: true };
    },
    async rules() {
      return [];
    },
  };
}

/** @param {number} ms @returns {Promise<void>} */
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Lets pending promise chains settle. */
const flush = () => new Promise((resolve) => { setImmediate(resolve); });

module.exports = {
  silentLogger,
  createTestEmitter,
  createTestClient,
  createFakeGroups,
  messageEvent,
  delay,
  flush,
};
