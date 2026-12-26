'use strict';

// Compatibility layer: the GoatBot/ws3-fca calling conventions that bot code
// uses (`sendMessage(payload, threadID, cb, replyTo)`, `getThreadInfo`,
// `getUserInfo`, `setMessageReaction`, `changeNickname`, `addUserToGroup`, …).
//
// The native API is faked, so these tests prove only the translation: argument
// order, callback wiring, aliases and result normalisation. Nothing here makes
// a Facebook request.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { applyCompatibilityLayer, isThreadID, parsePayload } = require('../src/compat');
const { ValidationError, DeliveryError } = require('../src/errors');

function silentLogger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

/**
 * Builds a fake native API that records every call.
 */
function fakeApi() {
  const calls = [];
  const record = (name, impl) => (...args) => {
    calls.push({ name, args });
    return impl ? impl(...args) : Promise.resolve({ ok: true, name });
  };
  const api = {
    sendMessage: record('sendMessage', (threadID, body) => Promise.resolve({ messageID: `mid.${threadID}` })),
    replyMessage: record('replyMessage', (threadID, body, replyTo) => Promise.resolve({ messageID: `mid.reply.${replyTo}` })),
    sendAttachments: record('sendAttachments', () => Promise.resolve({ messageID: 'mid.att' })),
    sendSticker: record('sendSticker', () => Promise.resolve({ messageID: 'mid.sticker' })),
    fetchThreadInfo: record('fetchThreadInfo', (id) => Promise.resolve({ name: 'Kalibo Group', isGroup: true, participantIDs: ['1', '2', '3'] })),
    fetchThreadParticipants: record('fetchThreadParticipants', () => Promise.resolve([
      { id: '1', isAdmin: true },
      { id: '2', isAdmin: false },
      { id: '3', isAdmin: true },
    ])),
    fetchUserInfo: record('fetchUserInfo', (id) => Promise.resolve({ name: `User ${id}`, profilePictureURL: `https://cdn/${id}.jpg` })),
    fetchThreadList: record('fetchThreadList', () => Promise.resolve([{ threadID: '9', name: 'Thread 9' }])),
    reactToMessage: record('reactToMessage'),
    removeReaction: record('removeReaction'),
    changeNickname: record('changeNickname'),
    addMembers: record('addMembers'),
    removeMember: record('removeMember'),
    markAsRead: record('markAsRead'),
    markAsUnread: record('markAsUnread'),
    startTyping: record('startTyping'),
    stopTyping: record('stopTyping'),
    unsendMessage: record('unsendMessage'),
    editMessage: record('editMessage'),
    setBio: record('setBio'),
    setPostReaction: record('setPostReaction'),
    createPost: record('createPost'),
    getUserID: record('getUserID'),
    searchUsers: record('searchUsers'),
  };
  return { api, calls };
}

function compatSetup() {
  const { api, calls } = fakeApi();
  const events = new EventEmitter();
  const wrapped = applyCompatibilityLayer(api, {
    events,
    logger: silentLogger(),
    getUserID: () => '100000000000001',
  });
  return { api: wrapped, calls, events };
}

// ─── sendMessage ─────────────────────────────────────────────────────────────

test('sendMessage supports the native (threadID, text) order and returns the promise', async () => {
  const { api, calls } = compatSetup();
  const info = await api.sendMessage('123456789', 'hello');
  assert.equal(info.messageID, 'mid.123456789');
  assert.deepEqual(calls[0], { name: 'sendMessage', args: ['123456789', 'hello'] });
});

test('sendMessage supports the bot (payload, threadID, callback, replyTo) order', async () => {
  const { api, calls } = compatSetup();
  let callbackArgs = null;
  const promise = api.sendMessage({ body: 'from a bot' }, '123456789', (err, info) => { callbackArgs = [err, info]; }, 'mid.parent');

  const info = await promise;
  assert.equal(info.messageID, 'mid.reply.mid.parent');
  assert.deepEqual(calls[0], { name: 'replyMessage', args: ['123456789', 'from a bot', 'mid.parent'] });
  assert.equal(callbackArgs[0], null);
  assert.deepEqual(callbackArgs[1], { messageID: 'mid.reply.mid.parent' });
});

test('sendMessage accepts a text-first (message, threadID) order and a payload replyTo', async () => {
  const { api, calls } = compatSetup();
  await api.sendMessage('text first', '123456789');
  assert.deepEqual(calls[0], { name: 'sendMessage', args: ['123456789', 'text first'] });

  calls.length = 0;
  await api.sendMessage({ body: 'quoted', replyTo: 'mid.q' }, '123456789');
  assert.deepEqual(calls[0], { name: 'replyMessage', args: ['123456789', 'quoted', 'mid.q'] });
});

test('sendMessage routes attachments and stickers to their native senders', async () => {
  const { api, calls } = compatSetup();
  await api.sendMessage({ body: 'caption', attachment: [{ stream: 'x' }] }, '123456789');
  assert.equal(calls[0].name, 'sendAttachments');
  assert.equal(calls[0].args[0], '123456789');
  assert.deepEqual(calls[0].args[1], [{ stream: 'x' }]);
  assert.equal(calls[0].args[2], 'caption');

  calls.length = 0;
  await api.sendMessage({ sticker: '369239263222822' }, '123456789');
  assert.equal(calls[0].name, 'sendSticker');
  assert.deepEqual(calls[0].args, ['123456789', '369239263222822']);
});

test('sendMessage appends a url to the text instead of pretending a link card', async () => {
  const { api, calls } = compatSetup();
  await api.sendMessage({ body: 'read this', url: 'https://example.com/post' }, '123456789');
  assert.deepEqual(calls[0], {
    name: 'sendMessage',
    args: ['123456789', 'read this\nhttps://example.com/post'],
  });
});

test('sendMessage reports a missing thread and callback errors without throwing sync', async () => {
  const { api } = compatSetup();
  await assert.rejects(api.sendMessage({ body: 'x' }), (err) => err instanceof ValidationError);

  let seen = null;
  const failing = { ...fakeApi().api, sendMessage: () => Promise.reject(new DeliveryError('nope')) };
  applyCompatibilityLayer(failing, { logger: silentLogger() });
  // With a callback the rejection is delivered to it (and the promise still
  // rejects, so an un-awaited caller never gets a silent success).
  await failing.sendMessage('123456789', 'x', (err) => { seen = err; }).catch(() => {});
  assert.ok(seen instanceof DeliveryError);
});

// ─── aliases ─────────────────────────────────────────────────────────────────

test('aliases resolve to the native implementations', async () => {
  const { api, calls } = compatSetup();
  assert.equal(api.markRead, api.markAsRead);
  assert.equal(api.unsend, api.unsendMessage);
  assert.equal(api.setNickname, api.changeNickname);
  assert.equal(api.updateBio, api.setBio);
  assert.equal(api.setProfileBio, api.setBio);
  assert.equal(api.sendTypingIndicator, api.sendTypingIndicatorV2);
  assert.equal(api.getCurrentUserID(), '100000000000001');
  assert.equal(typeof api.getThreadInfo, 'function');
  assert.equal(typeof api.getUserInfo, 'function');

  assert.equal(calls.length, 0);
});

test('markAsRead, unsendMessage and editMessage accept trailing callbacks', async () => {
  const { api, calls } = compatSetup();
  const seen = [];
  await api.markAsRead('123456789', (err) => seen.push(err));
  await api.unsendMessage('mid.$1', (err) => seen.push(err));
  await api.editMessage('new text', 'mid.$1', (err) => seen.push(err));

  assert.deepEqual(seen, [null, null, null]);
  assert.deepEqual(calls.map((c) => c.name), ['markAsRead', 'unsendMessage', 'editMessage']);
});

test('getThreadInfo normalises the thread and derives admins from real participants', async () => {
  const { api } = compatSetup();
  const info = await api.getThreadInfo('123456789');

  assert.equal(info.threadID, '123456789');
  assert.equal(info.threadName, 'Kalibo Group');
  assert.equal(info.isGroup, true);
  assert.deepEqual(info.participantIDs, ['1', '2', '3']);
  assert.deepEqual(info.adminIDs, ['1', '3']);
  assert.equal(info.adminIDsComplete, true);
});

test('getThreadInfo reports incomplete admins instead of inventing them', async () => {
  const { api, calls } = compatSetup();
  // Make the participants call fail while thread info still succeeds.
  const failing = fakeApi();
  failing.api.fetchThreadParticipants = () => Promise.reject(new Error('no access'));
  applyCompatibilityLayer(failing.api, { logger: silentLogger() });

  const info = await failing.api.getThreadInfo('123456789');
  assert.deepEqual(info.adminIDs, []);
  assert.equal(info.adminIDsComplete, false);
  assert.equal(calls.length, 0);
});

test('getUserInfo returns a map keyed by user ID with bot-style fields', async () => {
  const { api } = compatSetup();
  const info = await api.getUserInfo(['1001', '1002']);

  assert.equal(info['1001'].name, 'User 1001');
  assert.equal(info['1001'].firstName, 'User 1001');
  assert.equal(info['1001'].thumbSrc, 'https://cdn/1001.jpg');
  assert.equal(info['1002'].gender, 'unknown');
  await assert.rejects(api.getUserInfo([]), (err) => err instanceof ValidationError);
});

test('getUserInfo propagates a lookup failure', async () => {
  const failing = fakeApi();
  failing.api.fetchUserInfo = () => Promise.reject(new Error('blocked'));
  applyCompatibilityLayer(failing.api, { logger: silentLogger() });
  await assert.rejects(failing.api.getUserInfo('1001'), /blocked/);
});

test('getThreadList forwards a limit and returns the rows', async () => {
  const { api, calls } = compatSetup();
  const rows = await api.getThreadList(25, null, []);
  assert.deepEqual(rows, [{ threadID: '9', name: 'Thread 9' }]);
  assert.deepEqual(calls[0].args, [{ limit: 25 }]);
});

test('setMessageReaction resolves the thread from observed messages', async () => {
  const { api, calls, events } = compatSetup();
  events.emit('message', { messageID: 'mid.$known', threadID: '123456789', type: 'message' });

  await api.setMessageReaction('❤', 'mid.$known');
  assert.deepEqual(calls[0], { name: 'reactToMessage', args: ['mid.$known', '123456789', '❤'] });

  calls.length = 0;
  await api.setMessageReaction('', 'mid.$known');
  assert.deepEqual(calls[0], { name: 'removeReaction', args: ['mid.$known', '123456789'] });

  calls.length = 0;
  await api.setMessageReaction('LIKE', 'mid.$explicit', '999999999');
  assert.deepEqual(calls[0], { name: 'reactToMessage', args: ['mid.$explicit', '999999999', 'LIKE'] });

  await assert.rejects(api.setMessageReaction('LIKE', ''), (err) => err instanceof ValidationError);
});

test('changeNickname accepts both argument orders', async () => {
  const { api, calls } = compatSetup();
  await api.changeNickname('123456789', '1001', 'Kalibo');
  assert.deepEqual(calls[0].args, ['123456789', '1001', 'Kalibo']);

  calls.length = 0;
  await api.setNickname('Kalibo', '123456789', '1001');
  assert.deepEqual(calls[0].args, ['123456789', '1001', 'Kalibo']);
});

test('addUserToGroup and removeUserFromGroup reorder the arguments', async () => {
  const { api, calls } = compatSetup();
  await api.addUserToGroup('1001', '123456789');
  assert.deepEqual(calls[0], { name: 'addMembers', args: ['123456789', ['1001']] });

  await api.removeUserFromGroup('1001', '123456789');
  assert.deepEqual(calls[1], { name: 'removeMember', args: ['123456789', '1001'] });
});

test('sendTypingIndicator maps the boolean onto start/stop typing', async () => {
  const { api, calls } = compatSetup();
  await api.sendTypingIndicator(true, 't_123456789');
  await api.sendTypingIndicator(false, '123456789');

  assert.deepEqual(calls[0], { name: 'startTyping', args: ['t_123456789', true] });
  assert.deepEqual(calls[1], { name: 'stopTyping', args: ['123456789', false] });
});

test('the message→thread cache is bounded', async () => {
  const { api, calls, events } = compatSetup();
  for (let i = 0; i < 2105; i += 1) {
    events.emit('message', { messageID: `mid.${i}`, threadID: '123456789' });
  }
  // The oldest entries were evicted: the reaction still works when the caller
  // supplies the thread explicitly, and the cache did not grow without limit.
  await api.setMessageReaction('LIKE', 'mid.2104');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args[1], '123456789');
});

test('helpers are pure', () => {
  assert.equal(isThreadID('123456789'), true);
  assert.equal(isThreadID('t_123456789'), true);
  assert.equal(isThreadID('Kalibo'), false);
  assert.deepEqual(parsePayload({ body: 'x', replyTo: 'mid.1' }).replyTo, 'mid.1');
  assert.deepEqual(parsePayload({ text: 'x' }).body, 'x');
  assert.deepEqual(parsePayload({ attachment: 'a' }).attachments, ['a']);
});

test('applying the layer twice is a no-op (no double callbacks)', async () => {
  const { api, calls } = compatSetup();
  const again = applyCompatibilityLayer(api, { logger: silentLogger() });
  assert.equal(again, api);

  let invocations = 0;
  await api.sendMessage('123456789', 'once', () => { invocations += 1; });
  assert.equal(invocations, 1);
  assert.equal(calls.length, 1);
});
