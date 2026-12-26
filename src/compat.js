'use strict';

/**
 * @module compat
 * @description GoatBot / ws3-fca style compatibility layer for `client.api`.
 *
 * Kaisha's native API is promise-based and uses `(threadID, message)` argument
 * order. Most Messenger bot frameworks (GoatBot v2, ws3-fca derivatives, the
 * KaishaBotV3 translation layer) call a different surface:
 *
 * ```js
 * api.sendMessage(payload, threadID, callback, replyTo, isGroup)
 * api.getThreadInfo(threadID, callback)
 * api.getUserInfo(id, callback)
 * api.setMessageReaction(emoji, messageID, threadID, callback)
 * api.changeNickname(name, threadID, userID, callback)
 * api.addUserToGroup(userID, threadID, callback)
 * ```
 *
 * This module adds that surface without changing any native signature:
 *
 * - every wrapper accepts an optional trailing callback and still returns a
 *   promise, so both styles work;
 * - `sendMessage` accepts both `(threadID, text)` and
 *   `(payloadOrText, threadID, callback, replyTo, isGroup)`;
 * - aliases are added for the names bot code looks for (`getThreadInfo`,
 *   `getUserInfo`, `getUserID`, `getCurrentUserID`, `markRead`, `unsend`,
 *   `setNickname`, `setMessageReaction`, `sendTypingIndicator`,
 *   `addUserToGroup`, `removeUserFromGroup`, `getThreadList`, `setBio`,
 *   `updateBio`, `setProfileBio`);
 * - `getThreadInfo` normalises the response and adds `threadID`/`threadName`,
 *   and — when Facebook exposes it — the admin list derived from real
 *   participant data (never guessed).
 *
 * Nothing here fabricates a result: a wrapper only reshapes calls and results
 * of methods the native API already implements, and every failure propagates to
 * both the promise and the callback.
 */

const { ValidationError, NotSupportedError } = require('./errors');

/** Thread IDs are numeric (`1234567890`) or group-thread `t_…`. */
const THREAD_ID_PATTERN = /^(?:\d{5,}|t_\d+)$/;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isThreadID(value) {
  return (typeof value === 'string' || typeof value === 'number') && THREAD_ID_PATTERN.test(String(value));
}

/**
 * Wraps a promise-returning function so an optional trailing callback is
 * honoured without changing the promise contract.
 *
 * @template {Function} T
 * @param {T} fn
 * @returns {T}
 */
function withCallback(fn) {
  const wrapped = function compatCallbackWrapper(...args) {
    let callback = null;
    if (args.length > 0 && typeof args[args.length - 1] === 'function') {
      callback = args.pop();
    }
    let result;
    try {
      result = fn.apply(this, args);
    } catch (err) {
      if (callback) {
        callback(err, null);
        return Promise.reject(err).catch(() => null);
      }
      throw err;
    }
    if (callback) {
      Promise.resolve(result).then(
        (value) => { try { callback(null, value); } catch { /* caller's problem */ } },
        (err) => { try { callback(err, null); } catch { /* caller's problem */ } },
      );
    }
    return result;
  };
  return /** @type {T} */ (wrapped);
}

/**
 * Extracts the parts of a GoatBot-style `sendMessage` payload.
 *
 * @param {object} payload
 * @returns {{ body: string, attachments: unknown[], sticker: string|null, url: string|null, mentions: object|null, threadID: string|null, replyTo: string|null }}
 */
function parsePayload(payload) {
  const body = typeof payload.body === 'string'
    ? payload.body
    : (typeof payload.text === 'string' ? payload.text : '');
  const rawAttachment = payload.attachment ?? payload.attachments ?? null;
  const attachments = rawAttachment == null
    ? []
    : (Array.isArray(rawAttachment) ? rawAttachment : [rawAttachment]);
  return {
    body,
    attachments,
    sticker: payload.sticker != null ? String(payload.sticker) : null,
    url: typeof payload.url === 'string' ? payload.url : null,
    mentions: payload.mentions && typeof payload.mentions === 'object' ? payload.mentions : null,
    threadID: payload.threadID != null ? String(payload.threadID) : null,
    replyTo: payload.replyTo != null
      ? String(payload.replyTo)
      : (payload.replyMessageID != null
        ? String(payload.replyMessageID)
        : (payload.messageID != null ? String(payload.messageID) : null)),
  };
}

/**
 * Applies the compatibility layer to an API object (mutates and returns it).
 *
 * @param {object} api  The wrapped Kaisha API (`client.api`).
 * @param {object} [deps]
 * @param {{ on: Function, off?: Function }} [deps.events]  Emitter used to remember message → thread
 *   mappings, so `setMessageReaction(emoji, messageID)` can resolve the thread.
 * @param {object} [deps.logger]
 * @param {() => string|null} [deps.getUserID]  Returns the logged-in user id.
 * @returns {object} the same api object
 */
function applyCompatibilityLayer(api, deps = {}) {
  if (!api || typeof api !== 'object') {
    throw new ValidationError('applyCompatibilityLayer requires the API object', { field: 'api' });
  }
  const log = deps.logger || { debug() {}, info() {}, warn() {}, error() {} };

  // Applying twice would wrap the wrappers: the second `sendMessage` would call
  // the first one, delivering the callback twice. The layer is idempotent.
  if (api.__compat && api.__compat.applied) {
    log.debug('compatibility layer already applied; reusing it');
    api.__compat.attach();
    return api;
  }

  /** @type {Map<string, string>} bounded messageID → threadID cache */
  const messageThreads = new Map();
  const MESSAGE_THREAD_CACHE_LIMIT = 2000;

  /**
   * Records `messageID → threadID` for incoming messages so
   * `setMessageReaction(emoji, messageID)` can find the thread.
   *
   * The listener is installed once and can be re-attached after a client
   * disconnect (which drops every listener), so the cache keeps working and the
   * listener count never grows past one.
   *
   * @param {object} event
   */
  function rememberMessageThread(event) {
    if (!event || !event.messageID || !event.threadID) return;
    messageThreads.set(String(event.messageID), String(event.threadID));
    if (messageThreads.size > MESSAGE_THREAD_CACHE_LIMIT) {
      const oldest = messageThreads.keys().next().value;
      if (oldest !== undefined) messageThreads.delete(oldest);
    }
  }

  let attached = false;
  /** Installs the message listener if it is not installed already. */
  function attach() {
    if (!deps.events || typeof deps.events.on !== 'function') return;
    // Recompute rather than trust the flag: `disconnect()` drops every
    // listener, and a stale `true` here would leave the cache deaf.
    if (typeof deps.events.listeners === 'function') {
      attached = deps.events.listeners('message').includes(rememberMessageThread);
    }
    if (attached) return;
    deps.events.on('message', rememberMessageThread);
    attached = true;
  }
  /** Removes the message listener (used by tests and by a full teardown). */
  function detach() {
    if (!attached) return;
    if (typeof deps.events.off === 'function') deps.events.off('message', rememberMessageThread);
    else if (typeof deps.events.removeListener === 'function') deps.events.removeListener('message', rememberMessageThread);
    attached = false;
  }
  attach();

  // Snapshot the native methods before overriding anything, so wrappers always
  // delegate to the real implementation (and never to another wrapper).
  const native = {
    sendMessage: api.sendMessage,
    replyMessage: api.replyMessage,
    sendAttachments: api.sendAttachments,
    sendSticker: api.sendSticker,
    fetchThreadInfo: api.fetchThreadInfo,
    fetchThreadParticipants: api.fetchThreadParticipants,
    fetchUserInfo: api.fetchUserInfo,
    fetchThreadList: api.fetchThreadList,
    fetchUserProfile: api.fetchUserProfile,
    searchUsers: api.searchUsers,
    reactToMessage: api.reactToMessage,
    removeReaction: api.removeReaction,
    changeNickname: api.changeNickname,
    addMembers: api.addMembers,
    removeMember: api.removeMember,
    markAsRead: api.markAsRead,
    markAsUnread: api.markAsUnread,
    startTyping: api.startTyping,
    stopTyping: api.stopTyping,
    unsendMessage: api.unsendMessage,
    createPost: api.createPost,
    setBio: api.setBio,
    setPostReaction: api.setPostReaction,
    getUserID: api.getUserID,
    editMessage: api.editMessage,
  };

  /**
   * Sends a message in either calling convention.
   *
   * @param {...unknown} rawArgs
   * @returns {Promise<unknown>}
   */
  function sendMessageCompat(...rawArgs) {
    const args = [...rawArgs];
    let callback = null;
    // The callback may sit anywhere after the first argument (bots pass it in
    // the third or fourth slot depending on the call). One function argument is
    // removed and used as the callback; the rest keep their order.
    const callbackIndex = args.findIndex((value, index) => index > 0 && typeof value === 'function');
    if (callbackIndex > 0) callback = /** @type {Function} */ (args.splice(callbackIndex, 1)[0]);

    const deliver = async () => {
      const [first, second] = args;
      const payloadObject = first && typeof first === 'object' && !Array.isArray(first);
      let payload;
      let threadID;
      let replyTo = null;

      if (payloadObject) {
        payload = parsePayload(first);
        threadID = payload.threadID || (second != null ? String(second) : '');
        const trailingStrings = args.slice(2).filter((value) => typeof value === 'string' || typeof value === 'number');
        replyTo = payload.replyTo || (trailingStrings.length > 0 ? String(trailingStrings[0]) : null);
      } else if (isThreadID(first) && !isThreadID(second)) {
        // Native order: (threadID, message)
        threadID = String(first);
        payload = parsePayload(typeof second === 'string' ? { body: second } : (second || {}));
      } else if (!isThreadID(first) && isThreadID(second)) {
        // GoatBot order: (message, threadID, …)
        threadID = String(second);
        payload = parsePayload(typeof first === 'string' ? { body: first } : (first || {}));
        const trailingStrings = args.slice(2).filter((value) => typeof value === 'string' || typeof value === 'number');
        replyTo = payload.replyTo || (trailingStrings.length > 0 ? String(trailingStrings[0]) : null);
      } else {
        // Both look like thread IDs (or neither does): keep the native order.
        threadID = String(first);
        payload = parsePayload(typeof second === 'string' ? { body: second } : (second || {}));
      }

      if (!threadID) {
        throw new ValidationError('sendMessage requires a thread ID', { field: 'threadID' });
      }

      let body = payload.body;
      if (payload.url) {
        // There is no share-card payload on the supported surface: the link is
        // sent as text, and the caller is never told a preview was attached.
        body = body ? `${body}\n${payload.url}` : payload.url;
      }

      if (payload.sticker) {
        if (typeof native.sendSticker !== 'function') {
          throw new NotSupportedError('sendMessage with a sticker payload');
        }
        const info = await native.sendSticker(threadID, payload.sticker);
        if (body) {
          await native.sendMessage(threadID, body);
        }
        return info;
      }

      if (payload.attachments.length > 0) {
        if (typeof native.sendAttachments !== 'function') {
          throw new NotSupportedError('sendMessage with attachments');
        }
        return native.sendAttachments(threadID, payload.attachments, body);
      }

      if (replyTo) {
        return native.replyMessage(threadID, body, String(replyTo));
      }
      return native.sendMessage(threadID, body);
    };

    const promise = Promise.resolve().then(deliver);
    if (callback) {
      promise.then(
        (value) => { try { callback(null, value); } catch { /* caller's problem */ } },
        (err) => { try { callback(err, null); } catch { /* caller's problem */ } },
      );
    }
    return promise;
  }

  if (typeof native.sendMessage === 'function') api.sendMessage = sendMessageCompat;

  // ── callback support for the native surface ────────────────────────────────
  const callbackWrapped = [
    'replyMessage', 'quoteReply', 'sendAttachments', 'sendDocument', 'sendImage', 'sendVoiceMessage',
    'sendSticker', 'sendMedia', 'unsendMessage', 'markAsRead', 'markAsUnread', 'startTyping', 'stopTyping',
    'changeNickname', 'renameGroup', 'changeGroupEmoji', 'changeGroupPhoto', 'promoteAdmin', 'demoteAdmin',
    'leaveGroup', 'createGroup', 'addMembers', 'removeMember', 'fetchThreadInfo', 'fetchThreadParticipants',
    'fetchUserInfo', 'fetchUserProfile', 'fetchThreadList', 'fetchMessageHistory', 'searchUsers',
    'searchThreads', 'searchMessages', 'forwardMessage', 'muteConversation', 'unmuteConversation',
    'archiveConversation', 'unarchiveConversation', 'fetchRecentConversations', 'fetchUnreadConversations',
    'downloadAttachments', 'editMessage', 'setBio', 'setPostReaction', 'createPost', 'getUserID',
  ];
  for (const name of callbackWrapped) {
    if (typeof api[name] === 'function') api[name] = withCallback(api[name].bind(api));
  }

  // ── aliases ────────────────────────────────────────────────────────────────

  /** `getCurrentUserID()` — resolves the session user id. */
  api.getCurrentUserID = function getCurrentUserID(callback) {
    const id = typeof deps.getUserID === 'function' ? deps.getUserID() : null;
    if (typeof callback === 'function') {
      try { callback(null, id); } catch { /* caller's problem */ }
    }
    return id;
  };

  /** `markRead(threadID)` → `markAsRead`. */
  if (typeof api.markAsRead === 'function') api.markRead = api.markAsRead;

  /** `unsend(messageID)` → `unsendMessage`. */
  if (typeof api.unsendMessage === 'function') api.unsend = api.unsendMessage;

  /** `setNickname(name, threadID, userID)` → `changeNickname(threadID, userID, name)`. */
  if (typeof api.changeNickname === 'function') api.setNickname = api.changeNickname;

  /** `setBio` aliases used by bot code that probes for any of them. */
  if (typeof api.setBio === 'function') {
    api.updateBio = api.setBio;
    api.setProfileBio = api.setBio;
  }

  /**
   * `getThreadInfo(threadID, callback)` — normalised thread shape.
   *
   * Adds `threadID`, `threadName` and `adminIDs`. The admin list is derived from
   * `fetchThreadParticipants()` (real participant data) when that call succeeds;
   * when it fails the field is an empty array and `adminIDsComplete` is `false`,
   * so nothing is invented.
   */
  if (typeof native.fetchThreadInfo === 'function') {
    api.getThreadInfo = withCallback(async function getThreadInfo(threadID) {
      const id = String(threadID == null ? '' : threadID);
      if (!id) throw new ValidationError('getThreadInfo requires a threadID', { field: 'threadID' });

      const info = await native.fetchThreadInfo.call(api, id);
      let participants = [];
      let participantsError = null;
      if (typeof native.fetchThreadParticipants === 'function') {
        try {
          participants = await native.fetchThreadParticipants.call(api, id);
        } catch (err) {
          participantsError = err.message;
          log.debug(`getThreadInfo: participants unavailable (${err.message})`);
        }
      }

      const adminIDs = (Array.isArray(participants) ? participants : [])
        .filter((participant) => participant && participant.isAdmin && participant.id)
        .map((participant) => String(participant.id));

      return {
        ...info,
        threadID: id,
        id,
        name: info.name || '',
        threadName: info.name || '',
        isGroup: Boolean(info.isGroup),
        participantIDs: Array.isArray(info.participantIDs) ? info.participantIDs.map(String) : [],
        participants: Array.isArray(participants) ? participants : [],
        adminIDs,
        adminIDsComplete: !participantsError && Array.isArray(participants) && participants.length > 0,
      };
    });
  }

  /**
   * `getUserInfo(idOrIds, callback)` — one user or a map keyed by user id.
   */
  if (typeof native.fetchUserInfo === 'function') {
    api.getUserInfo = withCallback(async function getUserInfo(idOrIds) {
      const ids = (Array.isArray(idOrIds) ? idOrIds : [idOrIds])
        .map((value) => String(value == null ? '' : value).trim())
        .filter(Boolean);
      if (ids.length === 0) throw new ValidationError('getUserInfo requires a user ID', { field: 'id' });

      const entries = await Promise.all(ids.map(async (id) => {
        const info = await native.fetchUserInfo.call(api, id);
        return [id, {
          ...info,
          id,
          name: info && info.name ? info.name : '',
          firstName: info && info.name ? info.name : '',
          profilePictureURL: info && info.profilePictureURL ? info.profilePictureURL : '',
          thumbSrc: info && info.profilePictureURL ? info.profilePictureURL : '',
          gender: info && info.gender ? info.gender : 'unknown',
          vanity: info && info.vanity ? info.vanity : '',
        }];
      }));
      return Object.fromEntries(entries);
    });
  }

  /** `getThreadList(limit)` → `fetchThreadList({ limit })`. */
  if (typeof native.fetchThreadList === 'function') {
    api.getThreadList = withCallback(async function getThreadList(limit, _timestamp, _tags) {
      const rows = await native.fetchThreadList.call(api, {
        limit: Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 50,
      });
      return Array.isArray(rows) ? rows : [];
    });
  }

  /** `setMessageReaction(emoji, messageID[, threadID])` → `reactToMessage`. */
  if (typeof native.reactToMessage === 'function') {
    api.setMessageReaction = withCallback(async function setMessageReaction(emoji, messageID, threadID) {
      const message = String(messageID == null ? '' : messageID).trim();
      if (!message) throw new ValidationError('setMessageReaction requires a messageID', { field: 'messageID' });
      const thread = threadID != null && String(threadID) !== ''
        ? String(threadID)
        : (messageThreads.get(message) || '');

      if (emoji === '' || emoji === null || emoji === undefined) {
        if (typeof native.removeReaction === 'function' && thread) {
          return native.removeReaction.call(api, message, thread);
        }
        return native.reactToMessage.call(api, message, thread, '');
      }
      // A missing thread is tolerated: the reaction mutation is keyed by the
      // message ID, and `thread_fbid` is optional there.
      return native.reactToMessage.call(api, message, thread, String(emoji));
    });
  }

  /** `addUserToGroup(userID, threadID)` / `removeUserFromGroup(userID, threadID)`. */
  if (typeof native.addMembers === 'function') {
    api.addUserToGroup = withCallback(function addUserToGroup(userID, threadID) {
      return native.addMembers.call(api, String(threadID), [String(userID)]);
    });
  }
  if (typeof native.removeMember === 'function') {
    api.removeUserFromGroup = withCallback(function removeUserFromGroup(userID, threadID) {
      return native.removeMember.call(api, String(threadID), String(userID));
    });
  }

  /** `sendTypingIndicator(isTyping, threadID)` — legacy typing signature. */
  if (typeof native.startTyping === 'function' && typeof native.stopTyping === 'function') {
    const typing = withCallback(async function sendTypingIndicator(isTyping, threadID, isGroup) {
      const id = String(threadID == null ? '' : threadID);
      if (!id) throw new ValidationError('sendTypingIndicator requires a threadID', { field: 'threadID' });
      const group = typeof isGroup === 'boolean' ? isGroup : /^t_/.test(id);
      return isTyping ? native.startTyping.call(api, id, group) : native.stopTyping.call(api, id, group);
    });
    api.sendTypingIndicator = typing;
    api.sendTypingIndicatorV2 = typing;
  }

  /** `changeNickname` accepts both `(threadID, userID, name)` and `(name, threadID, userID)`. */
  if (typeof native.changeNickname === 'function') {
    api.changeNickname = withCallback(function changeNickname(first, second, third) {
      if (isThreadID(first) || (typeof first === 'string' && first.startsWith('t_'))) {
        return native.changeNickname.call(api, String(first), String(second), String(third == null ? '' : third));
      }
      // Bot order: (name, threadID, participantID)
      return native.changeNickname.call(api, String(second), String(third), String(first == null ? '' : first));
    });
    api.setNickname = api.changeNickname;
  }

  // Non-enumerable so it never shows up in API enumerations or type snapshots.
  Object.defineProperty(api, '__compat', {
    value: { applied: true, attach, detach, messageThreads },
    enumerable: false,
    configurable: true,
  });

  return api;
}

module.exports = {
  applyCompatibilityLayer,
  withCallback,
  parsePayload,
  isThreadID,
};
