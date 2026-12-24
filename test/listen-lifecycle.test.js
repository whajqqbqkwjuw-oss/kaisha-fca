'use strict';

// Client lifecycle: listen() must be idempotent. A second call must share the
// first attempt instead of opening a second broker connection, replacing the
// manager callbacks and leaving the first promise unsettled forever.
//
// login()/mqtt/api are stubbed through the module cache, so nothing touches the
// network and no credentials are needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'src');

function stubModule(name, exports) {
  const resolved = require.resolve(path.join(ROOT, name));
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
  };
}

function makeFakeMqtt() {
  const state = {
    connectCalls: 0,
    disconnectCalls: 0,
    callbacks: null,
    connected: false,
    published: [],
  };
  const manager = {
    connect(onConnect, onDisconnect, onError) {
      state.connectCalls += 1;
      state.callbacks = { onConnect, onDisconnect, onError };
    },
    disconnect() {
      state.disconnectCalls += 1;
      state.connected = false;
    },
    isConnected() {
      return state.connected;
    },
    publish(topic, payload) {
      state.published.push({ topic, payload });
      return 1;
    },
    on() {},
    /** Test helper: simulate CONNACK returnCode=0. */
    simulateConnect() {
      state.connected = true;
      if (state.callbacks && state.callbacks.onConnect) state.callbacks.onConnect();
    },
  };
  return { manager, state };
}

let fakeMqtt = null;

// Stub before requiring the client factory so index.js picks these up.
stubModule('mqtt.js', {
  createMqttManager: () => fakeMqtt.manager,
  _MQTT_HOST: 'wss://edge-chat.facebook.com/chat',
});
stubModule('login.js', {
  loginWithAppState: async () => require('../src/session').createSession({
    cookies: { c_user: '100000000000001', xs: 'test-session' },
    cookieDetails: [],
    userID: '100000000000001',
    clientID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    dtsg: 'test-dtsg',
  }),
  loginWithCredentials: async () => {
    throw new Error('email login is not used in this test');
  },
});
stubModule('api.js', {
  createAPI: () => ({
    fetchSyncSequenceId: async () => 42,
    markAsRead: async () => {},
    sendMessage: async () => ({ messageID: 'mid.test' }),
  }),
});

const { login } = require('../src/index');

function flush(ticks = 4) {
  return new Promise((resolve) => {
    let n = 0;
    const step = () => (++n >= ticks ? resolve() : setImmediate(step));
    setImmediate(step);
  });
}

async function makeClient() {
  fakeMqtt = makeFakeMqtt();
  return login(
    { type: 'appstate', appstate: [{ name: 'c_user', value: '100000000000001', domain: '.facebook.com' }] },
    { logLevel: 'silent', e2eeEnabled: false, health: { enabled: false } }
  );
}

test('a second listen() shares the first attempt instead of opening another connection', async () => {
  const client = await makeClient();
  const readyEvents = [];
  client.events.on('ready', () => readyEvents.push(Date.now()));

  const first = client.listen();
  const second = client.listen();

  await flush();
  assert.equal(fakeMqtt.state.connectCalls, 1, 'only one broker connection is opened');
  assert.equal(first, second, 'both calls observe the same attempt');

  fakeMqtt.manager.simulateConnect();
  await Promise.all([first, second]);
  await flush();

  assert.equal(readyEvents.length, 1, '"ready" is emitted once, not once per listen() call');
  client.disconnect();
});

test('listen() works again after an intentional disconnect', async () => {
  const client = await makeClient();

  const first = client.listen();
  await flush();
  fakeMqtt.manager.simulateConnect();
  await first;

  client.disconnect();
  await flush();

  const connectsBefore = fakeMqtt.state.connectCalls;
  const again = client.listen();
  await flush();

  assert.equal(fakeMqtt.state.connectCalls, connectsBefore + 1, 'a fresh connection is opened');
  fakeMqtt.manager.simulateConnect();
  await again;

  client.disconnect();
});
