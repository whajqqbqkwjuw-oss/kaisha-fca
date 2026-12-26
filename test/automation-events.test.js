'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeAutomationEvent, createTypingApi } = require('../src/automation/events');
const { parseMembershipDelta } = require('../src/group-deltas');

const resolveName = async (id) => `user-${id}`;

test('completes membership events with group flag and names', async () => {
  const event = await normalizeAutomationEvent(
    'participant:join',
    { type: 'participant:join', threadID: '9', actorID: '1', addedIDs: ['2'] },
    resolveName,
  );
  assert.equal(event.isGroup, true);
  assert.equal(event.senderID, '2');
  assert.equal(event.senderName, 'user-2');
});

test('maps admin, presence and seen fields', async () => {
  const admin = await normalizeAutomationEvent('admin:promote', { targetID: '3' }, resolveName);
  assert.equal(admin.senderID, '3');
  const presence = await normalizeAutomationEvent('presence', { isActive: true }, resolveName);
  assert.equal(presence.status, 'active');
  const seen = await normalizeAutomationEvent('message:seen', { readerID: '4' }, resolveName);
  assert.equal(seen.senderID, '4');
});

test('stops typing only after the last overlapping request', async () => {
  let stops = 0;
  const api = createTypingApi({ startTyping: async () => {}, stopTyping: async () => { stops += 1; } });
  await api.startTyping('1');
  await api.startTyping('1');
  await api.stopTyping('1');
  assert.equal(stops, 0);
  await api.stopTyping('1');
  assert.equal(stops, 1);
});

test('parses Messenger membership delta classes', () => {
  const messageMetadata = { actorFbId: '1', threadKey: { threadFbId: '9' }, timestamp: '5' };
  const join = parseMembershipDelta({
    class: 'ParticipantsAddedToGroupThread',
    messageMetadata,
    addedParticipants: [{ userFbId: '2' }],
  });
  assert.deepEqual(join.addedIDs, ['2']);
  const leave = parseMembershipDelta({
    class: 'ParticipantLeftGroupThread',
    messageMetadata,
    leftParticipantFbId: '2',
  });
  assert.deepEqual(leave.removedIDs, ['2']);
  assert.equal(parseMembershipDelta({ class: 'NewMessage' }), null);
});
