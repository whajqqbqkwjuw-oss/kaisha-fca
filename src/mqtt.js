'use strict';

/**
 * @module mqtt
 * @description
 * Low-level MQTT-over-WebSocket transport for Messenger realtime events.
 *
 * This module builds MQTT packets directly and does not depend on an MQTT
 * client library or any existing Messenger wrapper library.
 *
 * MQTT protocol: 3.1 (MQIsdp / protocol level 3)
 * Transport: WebSocket (wss) via the ws package
 * Endpoint: wss://edge-chat.facebook.com/chat
 *
 * Connect flags used: 0x82
 *   Bit 7 = Username flag (0x80) — authentication JSON is in the username field
 *   Bit 1 = Clean Session (0x02)
 *
 * Prior bug: the code used 0x42 which set the Password flag (bit 6 = 0x40)
 * instead of the Username flag (bit 7 = 0x80).  The Messenger broker
 * authenticates via the username field; sending the credentials as the
 * password field causes CONNACK returnCode=5 (Not Authorized).
 */

const WebSocket = require('ws');
const crypto = require('crypto');
const dns = require('dns');
const { sleep, randomInt } = require('./utils');
const { cookieHeaderWithFallback } = require('./cookies');

const MQTT_HOST = 'wss://edge-chat.facebook.com/chat';
const MQTT_ORIGIN = 'https://www.facebook.com';

const MQTT_KEEPALIVE         = 10;
const MQTT_CONNECT_TIMEOUT   = 30_000;
const MQTT_CLOSE_CODE_NORMAL = 1000;  // Normal closure

function buildMqttUrl(sessionNumber) {
  return `${MQTT_HOST}?sid=${encodeURIComponent(String(sessionNumber))}`;
}

/*
 * MQTT packet type constants (first nibble of first byte).
 */
const CONNECT_PACKET_TYPE   = 0x10;
const SUBSCRIBE_PACKET_TYPE = 0x82;
const PINGREQ_PACKET_TYPE   = 0xC0;

/*
 * MQTT connect flags byte.
 *
 * MQTT 3.1 flags byte layout (MSB → LSB):
 *   Bit 7: Username flag  = 0x80
 *   Bit 6: Password flag  = 0x40
 *   Bit 5: Will Retain    = 0x20
 *   Bit 4: Will QoS MSB   = 0x10
 *   Bit 3: Will QoS LSB   = 0x08
 *   Bit 2: Will flag      = 0x04
 *   Bit 1: Clean Session  = 0x02
 *   Bit 0: Reserved       = 0x01 (must be 0)
 *
 * We use Username (0x80) + Clean Session (0x02) = 0x82.
 * The authentication JSON is placed in the username field of the payload.
 * No MQTT password field is sent.
 *
 * Password is not used by this transport.
 */
const MQTT_CONNECT_FLAGS = 0x82;  // Username + Clean Session

const DEFAULT_TOPICS = [
  '/legacy_web',
  '/t_ms',
  '/thread_typing',
  '/orca_typing_notifications',
  '/orca_presence',
  '/inbox',
  '/mercury',
  '/messaging_events',
  '/webrtc',
  '/rtc_multi',
  '/onevc',
  '/br_sr',
  '/sr_res',
  '/pp',
  '/webrtc_response',
  '/notify_disconnect',
  '/orca_message_notifications',
  '/ls_resp',
];

// ── MQTT encoding helpers ─────────────────────────────────────────────────────

/**
 * Encodes a string as an MQTT UTF-8 string (2-byte big-endian length prefix
 * followed by the UTF-8 bytes).
 *
 * @param {string} value
 * @returns {Buffer}
 */
function encodeMqttString(value) {
  const buffer = Buffer.from(String(value ?? ''), 'utf8');

  if (buffer.length > 0xffff) {
    throw new Error('MQTT string exceeds 65535 bytes');
  }

  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(buffer.length, 0);

  return Buffer.concat([length, buffer]);
}

/**
 * Encodes the MQTT remaining-length field using the variable-length encoding
 * defined in the MQTT 3.1 specification.
 *
 * @param {number} length
 * @returns {Buffer}
 */
function encodeRemainingLength(length) {
  if (!Number.isInteger(length) || length < 0 || length > 268435455) {
    throw new Error(`Invalid MQTT remaining length: ${length}`);
  }

  const bytes = [];

  do {
    let encoded = length % 128;
    length = Math.floor(length / 128);

    if (length > 0) {
      encoded |= 0x80;
    }

    bytes.push(encoded);
  } while (length > 0);

  return Buffer.from(bytes);
}

/**
 * Decodes the MQTT variable-length remaining-length field starting at byte
 * `start` (default: 1, the byte immediately after the fixed-header type byte).
 *
 * Returns `null` when the buffer does not yet contain enough bytes to decode
 * the field (indicating a partial / incomplete packet).
 *
 * Throws when the encoding is malformed (continuation bit set on four bytes).
 *
 * @param {Buffer} buffer
 * @param {number} [start=1]
 * @returns {{ value: number, offset: number } | null}
 */
function decodeRemainingLength(buffer, start = 1) {
  let multiplier = 1;
  let value = 0;
  let offset = start;

  for (let i = 0; i < 4; i++) {
    if (offset >= buffer.length) {
      return null;
    }

    const byte = buffer[offset++];

    value += (byte & 0x7f) * multiplier;

    if ((byte & 0x80) === 0) {
      return { value, offset };
    }

    multiplier *= 128;
  }

  throw new Error('Malformed MQTT remaining-length field');
}

// ── Session identifier ────────────────────────────────────────────────────────

/**
 * Generates a UUID v4 string using Node.js native crypto.
 * Used as the MQTT client identifier (d / cid).
 *
 * @returns {string}  e.g. "550e8400-e29b-41d4-a716-446655440000"
 */
function generateGUID() {
  return crypto.randomUUID();
}

/**
 * Generates a random MQTT session number used as the `s` field in the CONNECT
 * username JSON and as the `?sid=` URL parameter.
 *
 * The session uses: Math.floor(Math.random() * 9007199254740991) + 1
 *
 * @returns {number}
 */
function generateSessionNumber() {
  return Math.floor(Math.random() * 9007199254740991) + 1;
}

/** Generates a fallback persistent-style Messenger client ID. */
function generateClientID() {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let out = '';
  for (let i = 0; i < 20; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

// ── Session value helpers ─────────────────────────────────────────────────────

/**
 * Reads a named value from `session.data`, returning `fallback` when the
 * value is absent or null.
 *
 * @param {object} session
 * @param {string} name
 * @param {string} [fallback='']
 * @returns {string}
 */
function getSessionValue(session, name, fallback = '') {
  if (!session || !session.data) return fallback;

  const value = session.data[name];

  if (value === undefined || value === null) return fallback;

  return String(value);
}

/**
 * Reads a named cookie from `session.data.cookies`.
 *
 * @param {object} session
 * @param {string} name
 * @returns {string}
 */
function getCookie(session, name) {
  const cookies =
    session &&
    session.data &&
    session.data.cookies;

  if (!cookies || typeof cookies !== 'object') return '';

  return cookies[name] == null ? '' : String(cookies[name]);
}

// ── Packet builders ───────────────────────────────────────────────────────────

/**
 * Builds a complete MQTT 3.1 CONNECT packet.
 *
 * The packet structure is:
 *   [Fixed header: type 0x10 + remaining length]
 *   [Protocol name: "MQIsdp" / level 3 (MQTT 3.1)]
 *   [Connect flags: 0x82 = Username + Clean Session]
 *   [Keepalive: 60 s]
 *   [Client ID: "mqttwsclient" (fixed)]
 *   [Username: JSON authentication object]
 *
 * The username JSON carries all Messenger authentication material.
 * Authentication data is validated before packet construction.
 *
 * @param {object} session
 * @param {number} sessionNumber  - Random large integer for `s` field and ?sid= URL param.
 * @param {string} clientGUID     - UUID string for `d` field and ?cid= URL param.
 * @returns {Buffer}
 * @throws {Error} when required authentication material is missing.
 */
function buildConnectPacket(session, sessionNumber, clientGUID) {
  const userID =
    getSessionValue(session, 'userID') ||
    getCookie(session, 'c_user');

  if (!userID) {
    throw new Error(
      'Missing userID / c_user cookie — cannot authenticate MQTT session'
    );
  }

  if (!sessionNumber) {
    throw new Error(
      'Missing sessionNumber — cannot construct MQTT CONNECT packet'
    );
  }

  if (!clientGUID) {
    throw new Error(
      'Missing clientGUID — cannot construct MQTT CONNECT packet'
    );
  }

  /*
   * Messenger session username JSON.
   *
   * Authentication/session construction:
   *   `s` must be a random large integer (MQTT session number).
   *   Using the xs cookie in `s` caused CONNACK 5 and CONNACK 21 errors.
   *
   *   `mqtt_sid` must be empty string (current Messenger-compatible session format).
   *   The username intentionally stays limited to the established Messenger web fields.
   */
  // Keep the CONNECT username to the field set used by the
  // Messenger web MQTT client.  Do not add speculative fields here:
  // Facebook's broker is strict about this payload.
  const username = JSON.stringify({
    u: userID,
    s: sessionNumber,
    chat_on: true,
    fg: false,
    d: clientGUID,
    ct: 'websocket',
    aid: '219994525426954',
    aids: null,
    mqtt_sid: '',
    cp: 3,
    ecp: 10,
    st: [],
    pm: [],
    dc: '',
    no_auto_fg: true,
    gas: null,
    pack: [],
    p: null,
    php_override: '',
    a:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
      'AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/138.0.0.0 Safari/537.36',
  });

  /*
   * MQTT 3.1 variable header:
   *   Protocol name:  "MQIsdp" (6 bytes, length-prefixed = 8 bytes total) — MQTT 3.1
   *   Protocol level: 3 (1 byte) — MQTT 3.1
   *   Connect flags:  0x82 = Username (0x80) + Clean Session (0x02)
   *   Keepalive:      60 s (2 bytes big-endian)
   *
   *   NOTE: MQTT 3.1.1 ("MQTT"/level 4) causes the broker to close the WebSocket
   *   immediately with code=1000 reason="Bye" (no CONNACK at all).
   *   The Messenger broker requires MQTT 3.1 (MQIsdp/level 3).
   */
  const variableHeader = Buffer.concat([
    encodeMqttString('MQIsdp'),
    Buffer.from([3]),
    Buffer.from([MQTT_CONNECT_FLAGS]),
    Buffer.from([
      (MQTT_KEEPALIVE >> 8) & 0xff,
      MQTT_KEEPALIVE & 0xff,
    ]),
  ]);

  /*
   * MQTT 3.1 CONNECT payload (username flag set, no password flag):
   *   Client Identifier: "mqttwsclient" (fixed, Messenger expects this exact string)
   *   Username / auth JSON
   */
  const payload = Buffer.concat([
    encodeMqttString('mqttwsclient'),
    encodeMqttString(username),
  ]);

  const body = Buffer.concat([variableHeader, payload]);

  return Buffer.concat([
    Buffer.from([CONNECT_PACKET_TYPE]),
    encodeRemainingLength(body.length),
    body,
  ]);
}

/**
 * Builds a MQTT SUBSCRIBE packet.
 *
 * @param {Array<{ topic: string, qos: number }>} subscriptions
 * @param {number} packetID
 * @returns {Buffer}
 */
function buildSubscribePacket(subscriptions, packetID) {
  if (!Array.isArray(subscriptions) || subscriptions.length === 0) {
    throw new Error('Cannot build MQTT SUBSCRIBE without topics');
  }

  const id = Buffer.allocUnsafe(2);
  id.writeUInt16BE(packetID & 0xffff, 0);

  const topicBuffers = subscriptions.map((entry) => {
    if (!entry || !entry.topic) {
      throw new Error('Invalid MQTT subscription topic');
    }

    const qos = Number.isInteger(entry.qos) ? entry.qos : 0;

    if (qos < 0 || qos > 2) {
      throw new Error(`Invalid MQTT subscription QoS: ${qos}`);
    }

    return Buffer.concat([
      encodeMqttString(entry.topic),
      Buffer.from([qos]),
    ]);
  });

  const body = Buffer.concat([id, ...topicBuffers]);

  return Buffer.concat([
    Buffer.from([SUBSCRIBE_PACKET_TYPE]),
    encodeRemainingLength(body.length),
    body,
  ]);
}

/**
 * Builds an MQTT PUBLISH packet for a topic and payload.
 *
 * @param {string} topic
 * @param {string|Buffer|Uint8Array} payload
 * @param {{qos?:number,retain?:boolean}} [options]
 * @param {number} [packetID]
 * @returns {Buffer}
 */
function buildPublishPacket(topic, payload, { qos = 0, retain = false } = {}, packetID) {
  if (typeof topic !== 'string' || topic.length === 0 || /[+#]/.test(topic)) {
    throw new TypeError('MQTT PUBLISH topic must be a non-empty topic name without wildcards');
  }
  if (qos !== 0 && qos !== 1) {
    throw new RangeError('MQTT PUBLISH supports QoS 0 or 1');
  }
  if (qos === 1 && (!Number.isInteger(packetID) || packetID < 1 || packetID > 0xffff)) {
    throw new RangeError('MQTT QoS 1 PUBLISH requires a packet ID in [1, 65535]');
  }

  const topicBuffer = encodeMqttString(topic);
  const payloadBuffer = Buffer.isBuffer(payload)
    ? payload
    : Buffer.from(payload == null ? '' : payload);
  const identifier = qos === 1
    ? Buffer.from([(packetID >> 8) & 0xff, packetID & 0xff])
    : Buffer.alloc(0);
  const body = Buffer.concat([topicBuffer, identifier, payloadBuffer]);
  const header = 0x30 | (qos << 1) | (retain ? 0x01 : 0x00);

  return Buffer.concat([
    Buffer.from([header]),
    encodeRemainingLength(body.length),
    body,
  ]);
}

/**
 * Builds a MQTT PINGREQ packet.
 *
 * @returns {Buffer}
 */
function buildPingPacket() {
  return Buffer.from([PINGREQ_PACKET_TYPE, 0x00]);
}

// ── Packet parsing helpers ────────────────────────────────────────────────────

/**
 * Extracts the MQTT packet type (high nibble of first byte).
 *
 * @param {Buffer} buffer
 * @returns {number}
 */
function packetType(buffer) {
  return (buffer[0] & 0xf0) >> 4;
}

/**
 * Extracts the MQTT packet flags (low nibble of first byte).
 *
 * @param {Buffer} buffer
 * @returns {number}
 */
function packetFlags(buffer) {
  return buffer[0] & 0x0f;
}

/**
 * Parses a CONNACK packet body.
 *
 * CONNACK returnCode meanings:
 *   0 = Connection accepted
 *   1 = Unacceptable protocol version
 *   2 = Identifier rejected
 *   3 = Server unavailable
 *   4 = Bad username or password
 *   5 = Not authorized
 *
 * @param {Buffer} buffer - Complete CONNACK packet buffer.
 * @returns {{ valid: boolean, flags?: number, returnCode?: number, reason?: string }}
 */
function parseConnack(buffer) {
  const remaining = decodeRemainingLength(buffer);

  if (!remaining) {
    return { valid: false, reason: 'Incomplete CONNACK packet' };
  }

  if (
    remaining.value < 2 ||
    remaining.offset + remaining.value > buffer.length
  ) {
    return { valid: false, reason: 'Invalid CONNACK length' };
  }

  const offset = remaining.offset;

  return {
    valid:      true,
    flags:      buffer[offset],
    returnCode: buffer[offset + 1],
  };
}

// ── MQTT manager ──────────────────────────────────────────────────────────────

/**
 * Creates an MQTT-over-WebSocket manager that connects to the Messenger
 * realtime broker, handles MQTT framing, dispatches incoming messages to
 * registered handlers, and manages reconnection.
 *
 * @param {object} session                       - Hydrated Kaisha FCA session.
 * @param {import('./logger').Logger} logger
 * @param {object}  [opts={}]
 * @param {number}  [opts.maxReconnectAttempts=10]
 * @param {number}  [opts.reconnectBaseDelay=2000]
 * @returns {{ connect: Function, disconnect: Function, isConnected: Function, on: Function }}
 */
function createMqttManager(
  session,
  logger,
  {
    maxReconnectAttempts = 10,
    reconnectBaseDelay   = 2_000,
    /*
     * Socket factory.  Defaults to the real `ws` client; tests inject a fake
     * WebSocket so framing, reconnection and subscription restoration can be
     * exercised without opening a network connection.
     */
    createSocket         = (url, options) => new WebSocket(url, options),
  } = {}
) {
  /*
   * Active WebSocket instance.  Setting ws to null signals that no socket is
   * owned; comparing ws === socket inside event handlers prevents stale
   * closures from triggering reconnect or double-processing on replaced sockets.
   */
  let ws = null;

  let pingInterval   = null;
  let connectTimeout = null;

  let reconnectAttempts = 0;
  let intentionallyClosed = false;
  let authFailure         = false;  // set on definite auth/protocol rejections (returnCode 1,2,4,5,21)
  let sessionReady        = false;

  let packetIDCounter = 1;

  /*
   * MQTT packets can arrive split across WebSocket frames or multiple packets
   * can arrive in a single frame.  Accumulate raw bytes here and slice out
   * complete packets in the parser loop.
   */
  let receiveBuffer = Buffer.alloc(0);

  const handlers = new Map();

  let onConnectCallback    = null;
  let onDisconnectCallback = null;
  let onErrorCallback      = null;

  // ── Topic dispatch ──────────────────────────────────────────────────────────

  /**
   * Registers a handler for an MQTT topic or the wildcard `'*'`.
   *
   * @param {string}   topic
   * @param {Function} fn
   */
  function on(topic, fn) {
    if (typeof fn !== 'function') {
      throw new TypeError('MQTT handler must be a function');
    }

    if (!handlers.has(topic)) handlers.set(topic, []);

    handlers.get(topic).push(fn);
  }

  /**
   * Removes a previously registered handler.
   *
   * @param {string}   topic
   * @param {Function} fn
   * @returns {boolean} true when a handler was removed
   */
  function off(topic, fn) {
    const list = handlers.get(topic);
    if (!list) return false;
    const index = list.indexOf(fn);
    if (index === -1) return false;
    list.splice(index, 1);
    if (list.length === 0) handlers.delete(topic);
    return true;
  }

  /**
   * Dispatches a received payload to all handlers registered for `topic` and
   * to wildcard handlers registered under `'*'`.
   *
   * @param {string} topic
   * @param {Buffer} payload
   */
  function dispatch(topic, payload) {
    const exact    = handlers.get(topic) || [];
    const wildcard = handlers.get('*')   || [];

    for (const fn of [...exact, ...wildcard]) {
      try {
        fn(payload, topic);
      } catch (err) {
        logger.error(`MQTT topic handler failed for ${topic}:`, err);
      }
    }
  }

  // ── Timer management ────────────────────────────────────────────────────────

  function clearConnectTimeout() {
    if (connectTimeout) {
      clearTimeout(connectTimeout);
      connectTimeout = null;
    }
  }

  function stopPing() {
    if (pingInterval) {
      clearInterval(pingInterval);
      pingInterval = null;
    }
  }

  function startPing() {
    stopPing();

    pingInterval = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN || !sessionReady) return;

      try {
        ws.send(buildPingPacket());
        logger.debug('MQTT PINGREQ sent');
      } catch (err) {
        logger.warn('Failed to send MQTT PINGREQ:', err);
      }
    }, (MQTT_KEEPALIVE / 2) * 1000);

    if (typeof pingInterval.unref === 'function') pingInterval.unref();
  }

  // ── Subscribe ───────────────────────────────────────────────────────────────

  /**
   * Returns the next MQTT packet ID, wrapping from 65535 to 1 (never 0).
   *
   * MQTT packet identifiers are 16-bit unsigned integers.  The value 0 is
   * reserved and must not be used for SUBSCRIBE, PUBLISH, or UNSUBSCRIBE.
   *
   * @returns {number}
   */
  function nextPacketID() {
    const id = packetIDCounter;

    packetIDCounter++;

    if (packetIDCounter > 0xffff) {
      packetIDCounter = 1;
    }

    return id;
  }

  function subscribeToTopics() {
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionReady) {
      logger.warn('Cannot subscribe: MQTT session is not ready');
      return;
    }

    const subscriptions = DEFAULT_TOPICS.map((topic) => ({
      topic,
      qos: 0,
    }));

    const packet = buildSubscribePacket(
      subscriptions,
      nextPacketID()
    );

    ws.send(packet);

    logger.info(`MQTT SUBSCRIBE sent (${subscriptions.length} topics)`);
  }

  /**
   * Publishes a message to the active Messenger MQTT connection.
   *
   * @param {string} topic
   * @param {string|Buffer|Uint8Array} payload
   * @param {{qos?:number,retain?:boolean}} [options]
   * @returns {number|boolean} Packet ID for QoS 1, true for QoS 0.
   */
  function publish(topic, payload, options = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionReady) {
      throw new Error('Cannot publish: MQTT session is not connected');
    }

    const qos = options.qos === undefined ? 0 : options.qos;
    const packetID = qos === 1 ? nextPacketID() : undefined;
    const packet = buildPublishPacket(topic, payload, options, packetID);
    ws.send(packet);
    logger.debug(`MQTT PUBLISH sent: topic=${topic}, qos=${qos}, bytes=${packet.length}`);
    return packetID || true;
  }

  // ── Packet handlers ─────────────────────────────────────────────────────────

  /**
   * Handles a received CONNACK packet.
   *
   * ReturnCode 0: session established — start keepalive, subscribe, fire callback.
   * ReturnCode 1,2,4,5: permanent authentication/protocol rejections — mark authFailure,
   *   fire error callback, close socket.  Does NOT initiate reconnect.
   * ReturnCode 3: Server unavailable — temporary, should retry.
   * Other codes: unknown — log and attempt reconnect.
   *
   * @param {Buffer} buffer
   */
  function handleConnack(buffer) {
    // Diagnostic: log the raw CONNACK bytes
    logger.debug(
      `MQTT CONNACK raw: ${buffer.toString('hex')}`
    );

    const result = parseConnack(buffer);

    if (!result.valid) {
      logger.error(`Invalid MQTT CONNACK: ${result.reason}`);
      return;
    }

    logger.info(
      `MQTT CONNACK: flags=0x${result.flags.toString(16)}, returnCode=${result.returnCode}`
    );

    logger.debug(
      `MQTT CONNACK parsed: flags=${result.flags}, ` +
      `returnCode=${result.returnCode}, ` +
      `rawLength=${buffer.length}`
    );

    clearConnectTimeout();

    if (result.returnCode !== 0) {
      sessionReady = false;

      const descriptions = {
        1: 'Unacceptable protocol version',
        2: 'Identifier rejected',
        3: 'Server unavailable',
        4: 'Bad username or password',
        5: 'Not authorized',
      };

      /*
       * Return codes 1, 2, 4, 5 are permanent rejections that won't be resolved
       * by retrying with the same credentials.
       *
       * Return code 3 (Server unavailable) is temporary — reconnect is appropriate.
       *
       * Unknown codes (e.g., 21) are treated as unknown; we attempt reconnect
       * to gather more diagnostic data.
       */
      const permanentFailure =
        result.returnCode === 1 ||
        result.returnCode === 2 ||
        result.returnCode === 4 ||
        result.returnCode === 5 ||
        result.returnCode === 21;

      if (permanentFailure) {
        authFailure = true;
      }

      const description =
        descriptions[result.returnCode] ||
        `Non-standard broker return code ${result.returnCode}`;

      const error = new Error(
        `MQTT CONNECT rejected by broker: ${description} ` +
        `(return code ${result.returnCode})`
      );

      logger.error(error.message);

      if (onErrorCallback) {
        onErrorCallback(error);
      }

      /*
       * Close the WebSocket cleanly.  Use normal close code 1000 with a
       * descriptive reason.  The close handler will check authFailure to
       * decide whether to reconnect.
       */
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(
            MQTT_CLOSE_CODE_NORMAL,
            `MQTT return code ${result.returnCode}`
          );
        } catch {
          /* ignore close errors */
        }
      }

      return;
    }

    sessionReady      = true;
    reconnectAttempts = 0;
    authFailure       = false;

    logger.info('MQTT session established successfully');

    startPing();
    subscribeToTopics();

    if (onConnectCallback) {
      try {
        onConnectCallback();
      } catch (err) {
        logger.error('MQTT onConnect callback failed:', err);
      }
    }
  }

  /**
   * Handles a received PUBLISH packet.
   *
   * Extracts the topic and payload, then dispatches to registered handlers.
   *
   * @param {Buffer} buffer
   * @param {{ value: number, offset: number }} remaining
   */
  function handlePublish(buffer, remaining) {
    let offset = remaining.offset;

    if (offset + 2 > buffer.length) {
      logger.warn('Invalid MQTT PUBLISH: missing topic length');
      return;
    }

    const topicLength = buffer.readUInt16BE(offset);
    offset += 2;

    if (offset + topicLength > buffer.length) {
      logger.warn('Invalid MQTT PUBLISH: incomplete topic');
      return;
    }

    const topic = buffer
      .subarray(offset, offset + topicLength)
      .toString('utf8');

    offset += topicLength;

    const qos = (buffer[0] & 0x06) >> 1;

    if (qos === 1 || qos === 2) {
      if (offset + 2 > buffer.length) {
        logger.warn('Invalid MQTT PUBLISH: missing packet identifier');
        return;
      }
      offset += 2;
    }

    const payload = buffer.subarray(offset);

    logger.debug(`MQTT PUBLISH topic=${topic}, payload=${payload.length} bytes`);

    dispatch(topic, payload);
  }

  /**
   * Dispatches a single complete MQTT packet to the appropriate handler.
   *
   * @param {Buffer} buffer - One complete MQTT packet.
   */
  function handlePacket(buffer) {
    if (!buffer || buffer.length < 2) return;

    const type  = packetType(buffer);
    const flags = packetFlags(buffer);

    let remaining;

    try {
      remaining = decodeRemainingLength(buffer);
    } catch (err) {
      logger.error('Failed to decode MQTT packet:', err);
      return;
    }

    if (!remaining) return;

    const packetEnd = remaining.offset + remaining.value;

    if (packetEnd > buffer.length) {
      logger.warn('MQTT packet body is incomplete');
      return;
    }

    logger.debug(
      `MQTT RX: type=${type}, flags=0x${flags.toString(16)}, ` +
      `remaining=${remaining.value}, bytes=${buffer.length}`
    );

    switch (type) {
      case 2:  // CONNACK
        handleConnack(buffer);
        break;

      case 3:  // PUBLISH
        handlePublish(buffer, remaining);
        break;

      case 4:  // PUBACK
        if (remaining.value >= 2) {
          const acknowledgedID = buffer.readUInt16BE(remaining.offset);
          logger.debug(`MQTT PUBACK received: packetID=${acknowledgedID}`);
        }
        break;

      case 9:  // SUBACK
        logger.debug('MQTT SUBACK received');
        break;

      case 13: // PINGRESP
        logger.debug('MQTT PINGRESP received');
        break;

      default:
        logger.debug(`Unhandled MQTT packet type=${type}`);
        break;
    }
  }

  /**
   * Processes incoming WebSocket data.
   *
   * Data is appended to the receive buffer.  Complete MQTT packets are sliced
   * out and dispatched; any remainder is retained for the next call.
   *
   * This handles:
   *   - one WebSocket frame = one MQTT packet (common case)
   *   - one WebSocket frame containing multiple MQTT packets
   *   - an MQTT packet split across multiple WebSocket frames
   *
   * @param {Buffer | ArrayBuffer | string} data
   */
  function processIncomingData(data) {
    const incoming = Buffer.isBuffer(data)
      ? data
      : Buffer.from(data);

    if (incoming.length === 0) return;

    receiveBuffer =
      receiveBuffer.length === 0
        ? incoming
        : Buffer.concat([receiveBuffer, incoming]);

    while (receiveBuffer.length >= 2) {
      let remaining;

      try {
        remaining = decodeRemainingLength(receiveBuffer);
      } catch (err) {
        logger.error('MQTT RX parser error:', err);
        receiveBuffer = Buffer.alloc(0);
        return;
      }

      if (!remaining) {
        // Not enough bytes yet to decode the remaining-length field.
        return;
      }

      const packetLength = remaining.offset + remaining.value;

      if (receiveBuffer.length < packetLength) {
        // Full packet body has not arrived yet; wait for more data.
        return;
      }

      const packet = receiveBuffer.subarray(0, packetLength);
      receiveBuffer = receiveBuffer.subarray(packetLength);

      handlePacket(packet);
    }
  }

  // ── WebSocket factory ───────────────────────────────────────────────────────

  /**
   * Creates the WebSocket connection to the Messenger MQTT broker.
   *
   * Cookies are serialised from the session and sent as the Cookie header.
   * The WebSocket origin and referer headers match the Facebook web client.
   *
   * @param {number} sessionNumber - Random large integer for ?sid= and username `s`.
   * @param {string} clientGUID   - Persistent client identifier in username `d`.
   * @returns {WebSocket}
   */
  function createWebSocket(sessionNumber, clientGUID) {
    const cookies =
      session &&
      session.data &&
      session.data.cookies
        ? session.data.cookies
        : {};

    // Scoped records when available, plus any session cookie that has no record
    // (an appstate entry exported without a domain) so the broker always receives
    // the complete session.
    const cookieString = cookieHeaderWithFallback(
      Array.isArray(session?.data?.cookieDetails) ? session.data.cookieDetails : [],
      cookies,
      MQTT_HOST
    );

    /*
     * sid = random session number (matches `s` in username JSON)
     * clientGUID is carried in username `d` only.
     */
    const mqttUrl = buildMqttUrl(sessionNumber);

    logger.info('Connecting to Messenger MQTT broker…');
    logger.debug(`MQTT endpoint: ${MQTT_HOST}?sid=...`);

    // Diagnostic: DNS lookup before WebSocket creation
    const hostname = new URL(MQTT_HOST).hostname;
    dns.lookup(hostname, (err, address, family) => {
      if (err) {
        logger.error(`DNS lookup failed for ${hostname}: ${err.message}`);
      } else {
        logger.debug(`DNS resolved ${hostname} -> ${address} (IPv${family})`);
      }
    });

    logger.debug(`Messenger MQTT client ID: ${clientGUID}`);
    logger.debug(`Attempting WebSocket connection to ${mqttUrl}`);

    const socket = createSocket(mqttUrl, {
      headers: {
        Cookie:          cookieString,
        Origin:          MQTT_ORIGIN,
        Referer:         `${MQTT_ORIGIN}/`,
        Host:            new URL(mqttUrl).hostname,
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) ' +
          'AppleWebKit/537.36 (KHTML, like Gecko) ' +
          'Chrome/138.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control':   'no-cache',
        Pragma:            'no-cache',
        // Host, Connection, Upgrade, Sec-WebSocket-Version are set by ws
      },
      handshakeTimeout:  30_000,
      perMessageDeflate: false,
      protocolVersion: 13,
      origin: MQTT_ORIGIN,
    });

    return socket;
  }

  // ── Public connect / disconnect ─────────────────────────────────────────────

  /**
   * Opens an MQTT-over-WebSocket connection to the Messenger broker.
   *
   * Registers exactly one `message` handler on the WebSocket; all MQTT packet
   * parsing goes through `processIncomingData`.
   *
   * @param {Function} [onConnect]    - Called when CONNACK returnCode=0 is received.
   * @param {Function} [onDisconnect] - Called when the connection closes.
   * @param {Function} [onError]      - Called on authentication failures or fatal errors.
   */
  function connect(onConnect, onDisconnect, onError) {
    onConnectCallback    = onConnect;
    onDisconnectCallback = onDisconnect;
    onErrorCallback      = onError;

    intentionallyClosed = false;
    authFailure         = false;

    clearConnectTimeout();
    stopPing();

    receiveBuffer = Buffer.alloc(0);

    /*
     * Generate fresh session identifiers for each connection attempt.
     *
     * sessionNumber: random large integer → used as ?sid= URL param AND
     *                the `s` field in the CONNECT username JSON.
     * clientGUID:    UUID format → used as ?cid= URL param AND
     *                the `d` field in the CONNECT username JSON.
     *
     * Uses a fresh session identifier for each connection attempt.
     */
    const sessionNumber = generateSessionNumber();
    // Messenger uses the persistent client ID established during login for both
    // the `d` username field and the `cid` query parameter. A fresh UUID here
    // causes the broker to reject an otherwise valid CONNECT.
    const clientGUID =
      (session && session.data && session.data.clientID)
        ? String(session.data.clientID)
        : generateClientID();

    /*
     * Never leave a previous socket owned by this manager: replacing `ws`
     * without closing the old one leaks a connection and its listeners.
     */
    const previous = ws;
    ws = null;
    if (previous && (previous.readyState === WebSocket.OPEN || previous.readyState === WebSocket.CONNECTING)) {
      try {
        previous.close(MQTT_CLOSE_CODE_NORMAL, 'Replaced by a new connection');
      } catch { /**/ }
    }

    let socket;

    try {
      socket = createWebSocket(sessionNumber, clientGUID);
    } catch (err) {
      logger.error('Failed to create MQTT WebSocket:', err);
      if (onErrorCallback) onErrorCallback(err);
      return;
    }

    ws = socket;
    sessionReady = false;

    // ── WebSocket: open ───────────────────────────────────────────────────────

    socket.on('open', () => {
      if (ws !== socket) return;  // stale socket guard

      logger.info('WebSocket open, sending MQTT CONNECT…');

      let packet;

      try {
        packet = buildConnectPacket(session, sessionNumber, clientGUID);
      } catch (err) {
        logger.error('Failed to create MQTT CONNECT:', err);
        if (onErrorCallback) onErrorCallback(err);
        try { socket.close(MQTT_CLOSE_CODE_NORMAL, 'CONNECT build failed'); } catch { /**/ }
        return;
      }

      logger.info(`MQTT CONNECT packet created (${packet.length} bytes)`);
      logger.debug(`MQTT CONNECT header: ${packet.subarray(0, Math.min(packet.length, 32)).toString('hex')}`);

      try {
        socket.send(packet);
      } catch (err) {
        logger.error('Failed to send MQTT CONNECT:', err);
        if (onErrorCallback) onErrorCallback(err);
        return;
      }

      /*
       * Start a timeout.  If CONNACK is not received within
       * MQTT_CONNECT_TIMEOUT milliseconds we close the socket, which will
       * trigger the close handler and a reconnect.
       */
      clearConnectTimeout();

      connectTimeout = setTimeout(() => {
        if (
          !sessionReady &&
          ws === socket &&
          socket.readyState === WebSocket.OPEN
        ) {
          logger.warn(
            'MQTT CONNACK timeout; broker did not acknowledge CONNECT'
          );
          try {
            socket.close(MQTT_CLOSE_CODE_NORMAL, 'CONNACK timeout');
          } catch { /**/ }
        }
      }, MQTT_CONNECT_TIMEOUT);

      if (typeof connectTimeout.unref === 'function') {
        connectTimeout.unref();
      }
    });

    // ── WebSocket: message (single authoritative parser) ──────────────────────

    socket.on('message', (data) => {
      if (ws !== socket) return;  // stale socket guard
      processIncomingData(data);
    });

    // ── WebSocket: close ──────────────────────────────────────────────────────

    socket.on('close', async (code, reason) => {
      // ✅ Fixed: check if this socket is still the active one
      if (ws !== socket) {
        return;
      }

      ws = null;

      clearConnectTimeout();
      stopPing();

      sessionReady  = false;
      receiveBuffer = Buffer.alloc(0);

      const closeReason =
        Buffer.isBuffer(reason)
          ? reason.toString('utf8')
          : String(reason || '');

      logger.warn(
        `MQTT connection closed: code=${code}, reason=${closeReason || 'none'}`
      );

      if (onDisconnectCallback) {
        try {
          onDisconnectCallback(code);
        } catch (err) {
          logger.error('MQTT onDisconnect callback failed:', err);
        }
      }

      /*
       * Suppress reconnect in three cases:
       *
       *   intentionallyClosed — caller called disconnect()
       *   authFailure         — broker rejected CONNECT with code 1,2,4,5;
       *                          reconnecting with the same credentials is useless
       *   maxReconnectAttempts exhausted — give up and report error
       */
      if (intentionallyClosed) {
        return;
      }

      if (authFailure) {
        /*
         * onError was already fired in handleConnack for auth failures;
         * do not fire it again here.
         */
        logger.error(
          'MQTT authentication permanently rejected by broker — not reconnecting'
        );
        return;
      }

      if (reconnectAttempts >= maxReconnectAttempts) {
        if (onErrorCallback) {
          onErrorCallback(
            new Error('Maximum MQTT reconnect attempts reached')
          );
        }
        return;
      }

      reconnectAttempts++;

      const exponentialDelay =
        reconnectBaseDelay * Math.pow(2, reconnectAttempts - 1);

      const delay = Math.min(
        exponentialDelay + randomInt(0, 500),
        30_000
      );

      logger.info(
        `Reconnecting in ${delay}ms ` +
        `(attempt ${reconnectAttempts}/${maxReconnectAttempts})…`
      );

      await sleep(delay);

      if (intentionallyClosed || authFailure) return;

      connect(onConnectCallback, onDisconnectCallback, onErrorCallback);
    });

    // ── WebSocket: error ──────────────────────────────────────────────────────

    socket.on('error', (err) => {
      logger.error(`MQTT WebSocket error: ${err?.message || err}`);

      if (err?.stack) logger.debug(err.stack);

      /*
       * ws emits close after most connection errors.  Reconnection is handled
       * exclusively in the close handler to prevent duplicate reconnects.
       * Only surface the error to the caller when the session was previously
       * established (unexpected mid-session error).
       */
      if (onErrorCallback && sessionReady) {
        onErrorCallback(err);
      }
    });
  }

  /**
   * Closes the current MQTT connection without reconnecting.
   */
  function disconnect() {
    intentionallyClosed = true;
    sessionReady        = false;
    authFailure         = false;

    clearConnectTimeout();
    stopPing();

    receiveBuffer     = Buffer.alloc(0);
    reconnectAttempts = 0;

    const socket = ws;
    ws = null;

    if (socket) {
      try {
        if (
          socket.readyState === WebSocket.OPEN ||
          socket.readyState === WebSocket.CONNECTING
        ) {
          socket.close(MQTT_CLOSE_CODE_NORMAL, 'Client disconnect');
        }
      } catch { /**/ }
    }

    logger.info('MQTT connection closed by client');
  }

  /**
   * Returns true when there is an open WebSocket and the MQTT session has
   * been established (CONNACK returnCode=0 received).
   *
   * @returns {boolean}
   */
  function isConnected() {
    return (
      ws !== null &&
      ws.readyState === WebSocket.OPEN &&
      sessionReady
    );
  }

  return { connect, disconnect, isConnected, on, off, publish };
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  createMqttManager,

  /*
   * Internal exports for unit testing.
   * These are not part of the public API; the underscore prefix signals that.
   */
  _encodeRemainingLength: encodeRemainingLength,
  _decodeRemainingLength: decodeRemainingLength,
  _encodeMqttString:      encodeMqttString,
  _buildConnectPacket:    buildConnectPacket,
  _buildSubscribePacket:  buildSubscribePacket,
  _buildPublishPacket:    buildPublishPacket,
  _buildPingPacket:       buildPingPacket,
  _parseConnack:          parseConnack,
  _MQTT_CONNECT_FLAGS:    MQTT_CONNECT_FLAGS,
  _MQTT_HOST:              MQTT_HOST,
  _MQTT_ORIGIN:            MQTT_ORIGIN,
  _buildMqttUrl:           buildMqttUrl,
};