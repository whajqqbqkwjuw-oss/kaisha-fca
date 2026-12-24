'use strict';

// IQ request/response correlation: out-of-order answers, unknown and duplicate
// ids, error isolation, timeouts, send failures, and cleanup on disconnect.
// None of these may leak a pending promise or resolve with the wrong response.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceStore } = require('../src/e2ee/store');
const e2eeClient = require('../src/e2ee/client');

async function flush(ticks = 2) {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeClient() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-iq-'));
  const store = DeviceStore.fromFile(path.join(directory, 'e2ee_device.json'));
  const client = new e2eeClient.E2EEClient({ userID: '200', globalOptions: {} }, {});
  client.store = store;
  client.socket = { sendFrame() {} };
  return {
    directory,
    store,
    client,
    cleanup() {
      client.disconnect();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

function iqGet(id) {
  return { tag: 'iq', attrs: { id, to: 's.whatsapp.net', type: 'get', xmlns: 'encrypt' }, content: [{ tag: 'count' }] };
}

test('IQ responses are matched by id even when they arrive out of order', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    const first = client.requestIQ(iqGet('iq-a'), 2000);
    const second = client.requestIQ(iqGet('iq-b'), 2000);
    await flush();
    assert.deepEqual(Object.keys(client.pendingIQs).sort(), ['iq-a', 'iq-b']);

    // The answer for the *second* request arrives first.
    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-b', type: 'result' }, content: [{ tag: 'count', attrs: { value: '7' } }] });
    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-a', type: 'result' }, content: [{ tag: 'count', attrs: { value: '3' } }] });

    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.content[0].attrs.value, '3', 'the first request keeps its own answer');
    assert.equal(b.content[0].attrs.value, '7', 'the second request keeps its own answer');
    assert.equal(Object.keys(client.pendingIQs).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('an IQ answer for an unknown or already settled id is ignored', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;

    // Unknown id: nothing to correlate with, and nothing may throw.
    client.handleIQ({ tag: 'iq', attrs: { id: 'nobody-waiting', type: 'result' }, content: [] });
    assert.equal(Object.keys(client.pendingIQs).length, 0);

    const pending = client.requestIQ(iqGet('iq-once'), 2000);
    await flush();
    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-once', type: 'result' }, content: [{ tag: 'count', attrs: { value: '5' } }] });
    const answer = await pending;
    assert.equal(answer.content[0].attrs.value, '5');

    // A duplicate answer must not resolve anything else or resurrect the entry.
    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-once', type: 'result' }, content: [{ tag: 'count', attrs: { value: '9' } }] });
    assert.equal(Object.keys(client.pendingIQs).length, 0);
    assert.equal(answer.content[0].attrs.value, '5');
  } finally {
    harness.cleanup();
  }
});

test('one IQ error rejects only the request it belongs to', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    const failing = client.requestIQ(iqGet('iq-fail'), 2000);
    const succeeding = client.requestIQ(iqGet('iq-ok'), 2000);
    await flush();

    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-fail', type: 'error' }, content: [{ tag: 'error', attrs: { code: '500' } }] });
    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-ok', type: 'result' }, content: [{ tag: 'count', attrs: { value: '42' } }] });

    await assert.rejects(failing, /E2EE IQ error/);
    const ok = await succeeding;
    assert.equal(ok.content[0].attrs.value, '42');
    assert.equal(Object.keys(client.pendingIQs).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('an unanswered IQ times out with a classified error and clears its pending entry', async () => {
  const harness = makeClient();
  // The IQ timeout timer is unref'd on purpose so a pending request never keeps
  // the process alive; the test keeps the loop open to observe it fire.
  const keepAlive = setInterval(() => {}, 10);
  try {
    const { client } = harness;
    await assert.rejects(client.requestIQ(iqGet('iq-slow'), 20), (error) => {
      assert.equal(error.code, 'E2EE_IQ_TIMEOUT');
      assert.match(error.message, /iq-slow/);
      return true;
    });
    assert.equal(Object.keys(client.pendingIQs).length, 0);

    // A late answer after the timeout must be ignored, not resurrect the request.
    client.handleIQ({ tag: 'iq', attrs: { id: 'iq-slow', type: 'result' }, content: [] });
    assert.equal(Object.keys(client.pendingIQs).length, 0);
  } finally {
    clearInterval(keepAlive);
    harness.cleanup();
  }
});

test('a failed frame write rejects the IQ and drops it from the pending map', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    client.socket = {
      sendFrame() {
        throw new Error('E2EE socket write failed');
      },
    };
    await assert.rejects(client.requestIQ(iqGet('iq-write'), 2000), /socket write failed/);
    assert.equal(Object.keys(client.pendingIQs).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('disconnecting rejects every pending IQ instead of leaving it hanging', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    const first = client.requestIQ(iqGet('iq-1'), 5000);
    const second = client.requestIQ(iqGet('iq-2'), 5000);
    await flush();
    assert.equal(Object.keys(client.pendingIQs).length, 2);

    client.disconnect();

    for (const pending of [first, second]) {
      await assert.rejects(pending, (error) => {
        assert.ok(error && error.message, 'a rejection reason is always provided');
        return true;
      });
    }
    assert.equal(Object.keys(client.pendingIQs).length, 0);
  } finally {
    harness.cleanup();
  }
});

test('a prekey bundle with short id and registration nodes is parsed, not crashed on', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    const signed = store.signedPreKey;
    // Ids and the registration id with leading zero bytes stripped, which the
    // reference client tolerates.
    client.requestIQ = async () => ({
      tag: 'iq',
      attrs: { type: 'result' },
      content: [
        {
          tag: 'list',
          attrs: {},
          content: [
            {
              tag: 'user',
              attrs: { jid: '5511999999999.0:2@s.whatsapp.net' },
              content: [
                { tag: 'registration', attrs: {}, content: Buffer.from([1, 2]) },
                { tag: 'identity', attrs: {}, content: Buffer.alloc(32, 7) },
                {
                  tag: 'skey',
                  attrs: {},
                  content: [
                    { tag: 'id', attrs: {}, content: Buffer.from([3]) },
                    { tag: 'value', attrs: {}, content: Buffer.alloc(32, 5) },
                    { tag: 'signature', attrs: {}, content: Buffer.alloc(64, 9) },
                  ],
                },
                {
                  tag: 'key',
                  attrs: {},
                  content: [
                    { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 4]) },
                    { tag: 'value', attrs: {}, content: Buffer.alloc(32, 1) },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const bundle = await client.getPreKeyBundle('5511999999999.0:2@s.whatsapp.net');
    assert.equal(bundle.registrationId, 0x0102);
    assert.equal(bundle.signedPreKey.keyId, 3);
    assert.equal(bundle.preKey.keyId, 4);
    assert.equal(bundle.identityKey.length, 32);
    assert.ok(bundle.signedPreKey.signature.length > 0);
    assert.ok(signed);
  } finally {
    harness.cleanup();
  }
});
