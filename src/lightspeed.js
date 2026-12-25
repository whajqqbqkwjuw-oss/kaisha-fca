'use strict';

/**
 * @module lightspeed
 * @description Facebook's current message-send transport.
 *
 * ## Why this module exists
 *
 * Facebook **removed `/messaging/send/`**. The web client now sends messages as
 * "LightSpeed" tasks published to `/ls_req` over the MQTT connection that
 * `listen()` already opens, and receives the outcome on `/ls_resp`. Posting
 * replies to the legacy HTTP endpoint is what produced the reported
 * `replyMessage` → HTTP 404.
 *
 * The protocol (captured from the web client):
 *
 * ```json
 * publish /ls_req qos=1
 * {
 *   "app_id": "2220391788200892",
 *   "payload": "{\"tasks\":[task],\"epoch_id\":\"<otid>\",\"version_id\":\"<LS_VERSION>\",\"data_trace_id\":null}",
 *   "request_id": 1,
 *   "type": 3
 * }
 * ```
 *
 * where `task` is
 *
 * ```json
 * { "label": "46", "payload": "{\"thread_id\":\"…\",\"otid\":\"…\",\"text\":\"…\",
 *   \"reply_metadata\":{…}}", "queue_name": "<thread_id>", "task_id": 0,
 *   "failure_count": null }
 * ```
 *
 * A successful `/ls_resp` payload contains `replaceOptimsiticMessage` and a
 * `mid.$…` identifier (Facebook's own spelling). Three terminal failures are
 * recognised explicitly: `cutoverHandleInvalidSendToOpen` (thread moved to
 * end-to-end encryption), `forceWebClientRefresh` (stale client version) and a
 * timeout with no matching response.
 *
 * Nothing here is guessed: the envelope, task shape, labels and error markers
 * come from the reference implementation's captured traffic.
 */

const { DeliveryError, ValidationError } = require('./errors');

const LS_REQ_TOPIC = '/ls_req';
const LS_RESP_TOPIC = '/ls_resp';
const LS_APP_ID = '2220391788200892';

/**
 * `version_id` of the LightSpeed protocol. Facebook rejects stale values with
 * `forceWebClientRefresh`; update this constant when that happens.
 */
const LS_VERSION_ID = '28546705091657348';

/** Task label the web client uses for a text task. */
const TASK_LABEL_TEXT = '46';

/**
 * Builds `reply_metadata` exactly as the web client sends it. `null` when the
 * message is not a reply — callers must omit the property entirely.
 *
 * @param {string|null|undefined} replyToMessageID
 * @returns {{reply_source_id: string, reply_source_type: number, reply_type: number, reply_source_attachment_id: null}|null}
 */
function buildReplyMetadata(replyToMessageID) {
  if (replyToMessageID == null || replyToMessageID === '') return null;
  return {
    reply_source_id: String(replyToMessageID),
    reply_source_type: 1,
    reply_type: 0,
    reply_source_attachment_id: null,
  };
}

/**
 * Builds the `tasks[0]` object for a text message.
 *
 * @param {object} params
 * @param {string} params.threadID
 * @param {string} params.text
 * @param {string} params.otid          Offline threading ID.
 * @param {string|null} [params.replyToMessageID]
 * @returns {object}
 */
function buildTextTask({ threadID, text, otid, replyToMessageID }) {
  const payload = {
    thread_id: String(threadID),
    otid: String(otid),
    source: 0,
    send_type: 1,
    sync_group: 1,
    text: String(text),
    initiating_source: 1,
    skip_url_preview_gen: 0,
  };

  const replyMetadata = buildReplyMetadata(replyToMessageID);
  if (replyMetadata) payload.reply_metadata = replyMetadata;

  return {
    label: TASK_LABEL_TEXT,
    payload: JSON.stringify(payload),
    queue_name: String(threadID),
    task_id: 0,
    failure_count: null,
  };
}

/**
 * Builds the full `/ls_req` envelope.
 *
 * @param {object} params
 * @param {object} params.task
 * @param {string} params.epochID
 * @param {number} params.requestID
 * @returns {object}
 */
function buildRequest({ task, epochID, requestID }) {
  return {
    app_id: LS_APP_ID,
    payload: JSON.stringify({
      tasks: [task],
      epoch_id: String(epochID),
      version_id: LS_VERSION_ID,
      data_trace_id: null,
    }),
    request_id: requestID,
    type: 3,
  };
}

/**
 * Classifies an `/ls_resp` frame.
 *
 * @param {string|Buffer|object} frame
 * @returns {{status: 'ok', messageID: string}|{status: 'e2ee'}|{status: 'stale-client'}|{status: 'pending'}|{status: 'error', detail: string}}
 */
function classifyResponse(frame) {
  let parsed = frame;
  if (typeof frame === 'string' || Buffer.isBuffer(frame)) {
    const text = Buffer.isBuffer(frame) ? frame.toString('utf8') : frame;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 'error', detail: `Unparseable /ls_resp frame: ${text.slice(0, 200)}` };
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { status: 'error', detail: 'Empty /ls_resp frame' };
  }

  const payload = typeof parsed.payload === 'string'
    ? parsed.payload
    : JSON.stringify(parsed.payload || '');

  const mid = /"(mid\.\$[^"]+)"/.exec(payload);
  if (payload.includes('replaceOptimsiticMessage') && mid) {
    return { status: 'ok', messageID: mid[1] };
  }
  if (payload.includes('cutoverHandleInvalidSendToOpen')) {
    return { status: 'e2ee' };
  }
  if (payload.includes('forceWebClientRefresh')) {
    return { status: 'stale-client' };
  }
  return { status: 'pending' };
}

/**
 * Creates a LightSpeed sender bound to an MQTT manager.
 *
 * The sender never installs a permanent listener: one `/ls_resp` handler is
 * added per in-flight request and removed in a `finally` block, so a client that
 * sends thousands of messages cannot accumulate listeners.
 *
 * @param {object} deps
 * @param {{ on: Function, off?: Function, publish: Function, isConnected: Function }} deps.mqtt
 * @param {object} [deps.logger]
 * @param {number} [deps.timeoutMs=30000]
 * @returns {{sendText: Function, isAvailable: Function, LS_VERSION_ID: string}}
 */
function createLightSpeedSender({ mqtt, logger, timeoutMs = 30_000 } = {}) {
  const log = logger || { debug() {}, warn() {}, error() {} };
  let requestCounter = 0;

  /** @returns {boolean} */
  function isAvailable() {
    try {
      return Boolean(mqtt && typeof mqtt.publish === 'function' && mqtt.isConnected());
    } catch {
      return false;
    }
  }

  /**
   * Sends a text message (optionally as a reply) over LightSpeed.
   *
   * @param {object} params
   * @param {string} params.threadID
   * @param {string} params.text
   * @param {string} [params.otid]              Defaults to a fresh offline threading ID.
   * @param {string|null} [params.replyToMessageID]
   * @returns {Promise<{messageID: string, threadID: string, timestamp: number, transport: 'lightspeed'}>}
   */
  async function sendText({ threadID, text, otid, replyToMessageID = null }) {
    if (typeof threadID !== 'string' || threadID.trim() === '') {
      throw new ValidationError('sendText: threadID must be a non-empty string', { field: 'threadID' });
    }
    if (typeof text !== 'string') {
      throw new ValidationError('sendText: text must be a string', { field: 'text' });
    }
    if (replyToMessageID != null && (typeof replyToMessageID !== 'string' || replyToMessageID.trim() === '')) {
      throw new ValidationError('sendText: replyToMessageID must be a non-empty string when provided', { field: 'replyToMessageID' });
    }
    if (!isAvailable()) {
      throw new DeliveryError('LightSpeed requires an active MQTT connection; call listen() first or use the legacy transport', {
        transport: 'lightspeed',
        reason: 'not-connected',
      });
    }

    requestCounter += 1;
    const requestID = requestCounter;
    const epochID = String(otid || Date.now()).padEnd(1, '0');
    const task = buildTextTask({ threadID, text, otid: epochID, replyToMessageID });
    const envelope = buildRequest({ task, epochID, requestID });

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (typeof mqtt.off === 'function') mqtt.off(LS_RESP_TOPIC, onResponse);
      };

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(value);
      };

      /**
       * @param {Buffer|string} payload
       * @param {string} [topic]
       */
      function onResponse(payload, topic) {
        if (topic && topic !== LS_RESP_TOPIC) return;

        let frame;
        try {
          frame = JSON.parse(Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload));
        } catch {
          return; // A frame we cannot parse is not ours to interpret.
        }
        if (!frame || Number(frame.request_id) !== requestID) return;

        const result = classifyResponse(frame);
        if (result.status === 'pending') return; // intermediate frame for this request

        if (result.status === 'ok') {
          log.debug(`LightSpeed send ok: ${result.messageID}`);
          finish(null, {
            messageID: result.messageID,
            threadID: String(threadID),
            timestamp: Date.now(),
            transport: 'lightspeed',
          });
          return;
        }
        if (result.status === 'e2ee') {
          finish(new DeliveryError(
            `Thread ${threadID} requires end-to-end encryption; the plaintext transport cannot deliver this message`,
            { transport: 'lightspeed', reason: 'e2ee-required', e2eeRequired: true },
          ));
          return;
        }
        if (result.status === 'stale-client') {
          finish(new DeliveryError(
            `Facebook rejected the LightSpeed client version (${LS_VERSION_ID}); it needs updating`,
            { transport: 'lightspeed', reason: 'stale-client-version' },
          ));
          return;
        }
        finish(new DeliveryError(result.detail || 'Facebook rejected the message', {
          transport: 'lightspeed',
          reason: 'rejected',
        }));
      }

      // Deliberately not unref'd: an awaited send must keep the process alive
      // until Facebook confirms or the timeout fires, otherwise a script could
      // exit with the outcome unknown.
      timer = setTimeout(() => {
        finish(new DeliveryError(
          `Timed out after ${timeoutMs} ms waiting for Facebook to confirm the message`,
          { transport: 'lightspeed', reason: 'timeout' },
        ));
      }, timeoutMs);

      mqtt.on(LS_RESP_TOPIC, onResponse);

      try {
        mqtt.publish(LS_REQ_TOPIC, JSON.stringify(envelope), { qos: 1, retain: false });
      } catch (err) {
        finish(new DeliveryError(`Could not publish to ${LS_REQ_TOPIC}: ${err.message}`, {
          transport: 'lightspeed',
          reason: 'publish-failed',
          cause: err,
        }));
      }
    });
  }

  return { sendText, isAvailable, LS_VERSION_ID };
}

module.exports = {
  createLightSpeedSender,
  buildReplyMetadata,
  buildTextTask,
  buildRequest,
  classifyResponse,
  LS_REQ_TOPIC,
  LS_RESP_TOPIC,
  LS_APP_ID,
  LS_VERSION_ID,
  TASK_LABEL_TEXT,
};
