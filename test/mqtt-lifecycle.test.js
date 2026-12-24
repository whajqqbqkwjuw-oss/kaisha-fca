'use strict';

// MQTT transport lifecycle: CONNECT/CONNACK, subscription, framing across
// WebSocket frames, reconnection with subscription restoration, permanent
// auth rejection, duplicate suppression and client-initiated disconnect.
//
// A fake WebSocket is injected, so no network connection is opened and no
// real credentials are used.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createMqttManager } = require('../src/mqtt');

const OPEN = 1;
const CONNECTING = 0;
const CLOSED = 3;

function silentLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLogger() };
}

function flush(ticks = 3) {
  return new Promise((resolve) => {
    let n = 0;
    const step = () => (++n >= ticks ? resolve() : setImmediate(step));
    setImmediate(step);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class FakeSocket extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.readyState = CONNECTING;
    this.sent = [];
    this.closeCalls = [];
    this.rawSocket = null;
  }

  send(buffer) {
    if (this.readyState !== OPEN) throw new Error('fake socket is not open');
    this.sent.push(Buffer.from(buffer));
  }

  close(code = 1000, reason = '') {
    this.closeCalls.push({ code, reason });
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    setImmediate(() => this.emit('close', code, Buffer.from(String(reason))));
  }

  // Test helpers -------------------------------------------------------------
  open() {
    this.readyState = OPEN;
    this.emit('open');
  }

  deliver(buffer) {
    this.emit('message', Buffer.from(buffer));
  }

  /** Every MQTT packet type this socket was asked to send, in order. */
  sentTypes() {
    return this.sent.map((packet) => (packet[0] & 0xf0) >> 4);
  }

  subscribePacket() {
    return this.sent.find((packet) => (packet[0] & 0xf0) >> 4 === 8) || null;
  }
}

FakeSocket.OPEN = OPEN;
FakeSocket.CONNECTING = CONNECTING;
FakeSocket.CLOSED = CLOSED;

function connack(returnCode) {
  return Buffer.from([0x20, 0x02, 0x00, returnCode]);
}

function publish(topic, payload) {
  const topicBuffer = Buffer.from(topic, 'utf8');
  const length = Buffer.allocUnsafe(2);
  length.writeUInt16BE(topicBuffer.length, 0);
  const body = Buffer.concat([length, topicBuffer, Buffer.from(payload, 'utf8')]);
  assert.ok(body.length < 128, 'test payload must fit in a one-byte remaining length');
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

/** Topics carried by a SUBSCRIBE packet, decoded from the wire bytes. */
function subscribedTopics(packet) {
  let offset = 1;
  while (packet[offset] & 0x80) offset += 1; // skip remaining-length
  offset += 1;
  offset += 2; // packet identifier
  const topics = [];
  while (offset < packet.length) {
    const length = packet.readUInt16BE(offset);
    offset += 2;
    topics.push(packet.subarray(offset, offset + length).toString('utf8'));
    offset += length + 1; // + QoS byte
  }
  return topics;
}

function makeManager(overrides = {}) {
  const sockets = [];
  const session = {
    data: {
      userID: '100000000000001',
      clientID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      cookies: { c_user: '100000000000001', xs: 'test-session' },
      cookieDetails: [],
    },
  };
  const events = { connected: 0, disconnected: 0, errors: [] };
  const manager = createMqttManager(session, silentLogger(), {
    maxReconnectAttempts: 3,
    reconnectBaseDelay: 5,
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    ...overrides,
  });
  return { manager, sockets, events };
}

test('CONNACK 0 sends exactly one SUBSCRIBE with every realtime topic', async () => {
  const { manager, sockets, events } = makeManager();
  manager.connect(() => { events.connected += 1; });
  assert.equal(sockets.length, 1);

  const socket = sockets[0];
  socket.open();
  assert.deepEqual(socket.sentTypes(), [1], 'CONNECT is the first packet');

  socket.deliver(connack(0));
  await flush();
  assert.equal(events.connected, 1);
  assert.equal(manager.isConnected(), true);

  const subscribe = socket.subscribePacket();
  assert.ok(subscribe, 'a SUBSCRIBE packet is sent after CONNACK');
  const topics = subscribedTopics(subscribe);
  assert.ok(topics.includes('/t_ms'), 'message events are subscribed');
  assert.ok(topics.includes('/mercury'), 'sync queue responses are subscribed');
  assert.equal(new Set(topics).size, topics.length, 'no duplicate topics in one SUBSCRIBE');
  assert.equal(socket.sentTypes().filter((type) => type === 8).length, 1, 'exactly one SUBSCRIBE');

  manager.disconnect();
});

test('a packet split across frames and two packets in one frame are each dispatched once', async () => {
  const { manager, sockets } = makeManager();
  manager.connect();
  const socket = sockets[0];
  socket.open();
  socket.deliver(connack(0));
  await flush();

  const received = [];
  manager.on('/t_ms', (payload, topic) => received.push([topic, payload.toString('utf8')]));

  const first = publish('/t_ms', '{"delta":{"a":1}}');
  const second = publish('/t_ms', '{"delta":{"b":2}}');

  // One frame carrying two complete packets.
  socket.deliver(Buffer.concat([first, second]));
  await flush();
  assert.deepEqual(received, [
    ['/t_ms', '{"delta":{"a":1}}'],
    ['/t_ms', '{"delta":{"b":2}}'],
  ]);

  // One packet split across two frames: nothing is dispatched until it is whole.
  const split = publish('/t_ms', '{"delta":{"c":3}}');
  socket.deliver(split.subarray(0, 5));
  await flush();
  assert.equal(received.length, 2, 'an incomplete packet is buffered, not dispatched');
  socket.deliver(split.subarray(5));
  await flush();
  assert.deepEqual(received[2], ['/t_ms', '{"delta":{"c":3}}']);

  manager.disconnect();
});

test('a dropped connection reconnects and restores the subscription', async () => {
  const { manager, sockets, events } = makeManager();
  manager.connect(() => { events.connected += 1; }, () => { events.disconnected += 1; });

  sockets[0].open();
  sockets[0].deliver(connack(0));
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(manager.isConnected(), true);

  // Abnormal close, as a network drop would produce.
  sockets[0].readyState = CLOSED;
  sockets[0].emit('close', 1006, Buffer.from(''));
  await sleep(700);

  assert.equal(sockets.length, 2, 'a new socket is opened after the drop');
  assert.equal(events.disconnected, 1);

  const second = sockets[1];
  second.open();
  second.deliver(connack(0));
  await flush();

  assert.equal(events.connected, 2, 'the session is re-established');
  assert.equal(manager.isConnected(), true);
  const subscribe = second.subscribePacket();
  assert.ok(subscribe, 'subscriptions are restored on the new connection');
  assert.ok(subscribedTopics(subscribe).includes('/t_ms'));

  manager.disconnect();
});

test('a permanent CONNACK rejection surfaces one error and never reconnects', async () => {
  const errors = [];
  const { manager, sockets } = makeManager();
  manager.connect(undefined, undefined, (err) => errors.push(err));

  sockets[0].open();
  sockets[0].deliver(connack(5)); // Not authorized
  await sleep(700);

  assert.equal(errors.length, 1, 'the caller is told exactly once');
  assert.match(errors[0].message, /Not authorized|return code 5/);
  assert.equal(sockets.length, 1, 'no reconnect is attempted with rejected credentials');
  assert.equal(manager.isConnected(), false);
});

test('disconnect suppresses reconnection and closes the active socket', async () => {
  const { manager, sockets, events } = makeManager();
  manager.connect(() => { events.connected += 1; });
  sockets[0].open();
  sockets[0].deliver(connack(0));
  await flush();

  manager.disconnect();
  await sleep(700);

  assert.equal(sockets.length, 1, 'no reconnect after an intentional disconnect');
  assert.equal(manager.isConnected(), false);
  assert.equal(sockets[0].readyState, CLOSED);
});

test('connecting twice replaces the socket instead of leaking the first one', async () => {
  const { manager, sockets } = makeManager();
  manager.connect();
  sockets[0].open();
  sockets[0].deliver(connack(0));
  await flush();

  manager.connect();

  assert.equal(sockets.length, 2, 'a second connection is created');
  assert.equal(sockets[0].readyState, CLOSED, 'the replaced socket is closed, not leaked');
  assert.equal(manager.isConnected(), false, 'the new socket is not connected until its CONNACK');

  sockets[1].open();
  sockets[1].deliver(connack(0));
  await flush();
  assert.equal(manager.isConnected(), true);

  // The replaced socket must not be able to inject traffic or state.
  sockets[0].deliver(publish('/t_ms', '{"delta":{"stale":true}}'));
  const received = [];
  manager.on('/t_ms', (payload) => received.push(payload.toString('utf8')));
  await flush();
  assert.deepEqual(received, [], 'frames from a replaced socket are ignored');

  manager.disconnect();
});
