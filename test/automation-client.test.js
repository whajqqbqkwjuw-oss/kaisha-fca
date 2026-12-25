'use strict';

// Client wiring: the automation system created by login(), started by listen(),
// stopped by disconnect(), and re-attached — without duplicating listeners —
// when listen() runs again.
//
// login()/mqtt/api are stubbed through the module cache, so nothing touches the
// network and no credentials are needed.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'src');

/** @param {string} name @param {object} exports */
function stubModule(name, exports) {
  const resolved = require.resolve(path.join(ROOT, name));
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

const apiCalls = { reads: [], sent: [] };

const fakeMqtt = {
  connectCalls: 0,
  callbacks: null,
  connected: false,
  connect(onConnect, onDisconnect, onError) {
    fakeMqtt.connectCalls += 1;
    fakeMqtt.callbacks = { onConnect, onDisconnect, onError };
  },
  disconnect() { fakeMqtt.connected = false; },
  isConnected() { return fakeMqtt.connected; },
  publish() { return 1; },
  on() {},
  simulateConnect() {
    fakeMqtt.connected = true;
    if (fakeMqtt.callbacks) fakeMqtt.callbacks.onConnect();
  },
};

stubModule('mqtt.js', {
  createMqttManager: () => fakeMqtt,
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
  loginWithCredentials: async () => { throw new Error('email login is not used in this test'); },
});
stubModule('api.js', {
  createAPI: () => ({
    fetchSyncSequenceId: async () => 42,
    markAsRead: async (threadID) => { apiCalls.reads.push(threadID); },
    sendMessage: async (threadID, text) => {
      apiCalls.sent.push({ threadID, text });
      return { messageID: 'mid.test' };
    },
    replyMessage: async (threadID, text) => {
      apiCalls.sent.push({ threadID, text });
      return { messageID: 'mid.reply' };
    },
  }),
});

const { login } = require('../src/index');
const { createMemoryStore } = require('../src/automation/store');

function flush(ticks = 5) {
  return new Promise((resolve) => {
    let n = 0;
    const step = () => (++n >= ticks ? resolve() : setImmediate(step));
    setImmediate(step);
  });
}

async function makeClient(automationOptions = {}) {
  apiCalls.reads.length = 0;
  apiCalls.sent.length = 0;
  fakeMqtt.connectCalls = 0;
  fakeMqtt.connected = false;
  const store = automationOptions.store || createMemoryStore();

  const client = await login(
    { type: 'appstate', appstate: [{ name: 'c_user', value: '100000000000001', domain: '.facebook.com' }] },
    {
      logLevel: 'silent',
      e2eeEnabled: false,
      health: { enabled: false },
      automation: { store, ...automationOptions },
    },
  );
  return { client, store };
}

async function connect(client) {
  const listening = client.listen();
  await flush();
  fakeMqtt.simulateConnect();
  await listening;
  await flush();
}

test('login() attaches the automation system to the client and the wrapped API', async () => {
  const { client } = await makeClient();

  assert.equal(typeof client.automation.list, 'function');
  assert.equal(typeof client.automation.enable, 'function');
  assert.equal(typeof client.backup.createGroupBackup, 'function');
  assert.equal(typeof client.automationCommands, 'function');
  assert.equal(client.api.automation, client.automation, 'api.automation mirrors the client');
  assert.equal(client.api.backup, client.backup);

  assert.equal(client.automation.list().length, 44);
  assert.ok(client.automation.list().every((entry) => entry.enabled === false), 'nothing is on by default');
  assert.equal(client.automation.status().listening, 0, 'nothing listens before listen()');

  await client.disconnect();
});

test('listen() starts enabled automations and disconnect() stops them', async () => {
  const { client } = await makeClient();
  const baseline = client.events.listenerCount('message');
  client.automation.enable('autoread');
  await connect(client);

  assert.ok(client.automation.status().listening >= 1);
  assert.equal(client.events.listenerCount('message'), baseline + 1);

  client.events.emit('message', {
    type: 'message',
    threadID: 't-wire',
    messageID: 'm-wire-1',
    senderID: '999',
    body: 'hi',
  });
  await flush(10);
  assert.deepEqual(apiCalls.reads, ['t-wire']);

  const listenersBeforeDisconnect = client.events.listenerCount('message');
  await client.disconnect();

  assert.equal(client.automation.status().listening, 0);
  assert.ok(client.events.listenerCount('message') < listenersBeforeDisconnect);
});

test('reconnect() tears down and restarts without duplicating listeners', async () => {
  const { client } = await makeClient();
  client.automation.enable('autoread');

  await connect(client);
  const afterListen = client.events.listenerCount('message');

  const pending = client.reconnect();
  await flush();
  fakeMqtt.simulateConnect();
  await pending;
  await flush();

  assert.equal(client.events.listenerCount('message'), afterListen);
  assert.equal(client.automation.status().listening, 1);

  await client.disconnect();
});

test('a second listen() re-attaches automations without duplicating listeners', async () => {
  const { client } = await makeClient();
  client.automation.enable('autoread');

  await connect(client);
  const afterFirst = client.events.listenerCount('message');
  await client.disconnect();

  await connect(client);
  await connect(client);

  assert.equal(client.events.listenerCount('message'), afterFirst, 'exactly one listener per automation');

  client.events.emit('message', {
    type: 'message',
    threadID: 't-wire-2',
    messageID: 'm-wire-2',
    senderID: '999',
    body: 'again',
  });
  await flush(10);

  assert.deepEqual(apiCalls.reads, ['t-wire-2'], 'the handler ran once, not once per listen()');

  await client.disconnect();
});

test('automation state survives a disconnect/listen cycle within the same store', async () => {
  const { client } = await makeClient();
  client.automation.enable('autoread');
  await connect(client);
  await client.disconnect();

  // A fresh client over the same store sees the persisted intent once it has
  // read the store (init() runs automatically on the first listen()).
  const second = await makeClient({ store: client.automationStore });
  await second.client.automation.init();
  assert.equal(second.client.automation.get('autoread').enabled, true);

  await connect(second.client);
  assert.ok(second.client.automation.status().listening >= 1);
  await second.client.disconnect();
});

test('the command handler is reachable from the client and refuses non-admins', async () => {
  const { client } = await makeClient({ adminIDs: ['100000000000001'] });

  const denied = await client.automationCommands({ text: 'kaisha automation on autoread', senderID: '2' });
  assert.equal(denied.ok, false);

  const allowed = await client.automationCommands({ text: 'kaisha automation on autoread', senderID: '100000000000001' });
  assert.equal(allowed.ok, true);
  assert.equal(client.automation.get('autoread').enabled, true);

  await client.disconnect();
});
