'use strict';

/**
 * @module group-deltas
 * @description Parses the `/t_ms` membership delta classes that listener.js does
 * not handle and emits them as participant events.
 */

const { tryParseJSON } = require('./utils');

/**
 * @param {object} delta
 * @returns {object|null}
 */
function parseMembershipDelta(delta) {
  if (!delta || typeof delta !== 'object') return null;
  const isJoin = delta.class === 'ParticipantsAddedToGroupThread';
  const isLeave = delta.class === 'ParticipantLeftGroupThread';
  if (!isJoin && !isLeave) return null;

  const meta = delta.messageMetadata || {};
  const threadID = meta.threadKey && meta.threadKey.threadFbId;
  if (!threadID) return null;

  const rawIDs = isJoin
    ? (Array.isArray(delta.addedParticipants) ? delta.addedParticipants : []).map((p) => p && p.userFbId)
    : [delta.leftParticipantFbId];
  const ids = rawIDs.filter(Boolean).map(String);
  if (ids.length === 0) return null;

  return {
    type: isJoin ? 'participant:join' : 'participant:leave',
    threadID: String(threadID),
    actorID: String(meta.actorFbId || ''),
    [isJoin ? 'addedIDs' : 'removedIDs']: ids,
    isGroup: true,
    timestamp: Number(meta.timestamp || Date.now()),
  };
}

/**
 * @param {{ on: Function }} mqttManager
 * @param {{ emit: Function }} emitter
 * @param {object} logger
 */
function attachGroupDeltaListener(mqttManager, emitter, logger) {
  mqttManager.on('/t_ms', (payload) => {
    try {
      const raw = payload.toString('utf8');
      const data = tryParseJSON(raw) || tryParseJSON(raw.replace(/^\d+/, '').trim());
      if (!data || !Array.isArray(data.deltas)) return;

      for (const delta of data.deltas) {
        const event = parseMembershipDelta(delta);
        if (!event) continue;
        emitter.emit(event.type, event);
        emitter.emit(event.type === 'participant:join' ? 'user:added' : 'user:removed', event);
        emitter.emit('thread:update', {
          type: 'thread:update',
          updateType: event.type,
          threadID: event.threadID,
          actorID: event.actorID,
          timestamp: event.timestamp,
          data: event,
        });
      }
    } catch (err) {
      logger.error('Error parsing membership delta:', err.message);
    }
  });
}

module.exports = { attachGroupDeltaListener, parseMembershipDelta };
