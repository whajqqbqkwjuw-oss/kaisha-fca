'use strict';

// Prekey synchronization: server count classification, upload acknowledgment,
// deduplication, rotation policy, retries, and readiness reporting.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceStore } = require('../src/e2ee/store');
const e2eeClient = require('../src/e2ee/client');
const binary = require('../src/e2ee/binary');

const DAY_MS = 24 * 60 * 60 * 1000;

async function flush(ticks = 1) {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeClient() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-prekey-sync-'));
  const file = path.join(directory, 'e2ee_device.json');
  const store = DeviceStore.fromFile(file);
  const client = new e2eeClient.E2EEClient({ userID: '200', globalOptions: {} }, {});
  client.store = store;
  client.socket = { sendFrame() {} };
  const sent = [];
  return {
    directory,
    file,
    store,
    client,
    sent,
    cleanup() {
      client.disconnect();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

function readStoreFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Decodes the skey id carried by an upload IQ so tests can compare what was
// actually sent with what is on disk.
function uploadedSignedPreKeyId(iq) {
  const skeyNode = iq.content.find(
    (node) => Buffer.isBuffer(node) && binary.unmarshal(Buffer.concat([Buffer.from([0]), node])).tag === 'skey'
  );
  assert.ok(skeyNode, 'upload IQ must carry a signed prekey node');
  const skey = binary.unmarshal(Buffer.concat([Buffer.from([0]), skeyNode]));
  const idNode = skey.content.find((child) => child && child.tag === 'id');
  return idNode.content.readUIntBE(0, Math.min(idNode.content.length, 3));
}

function countUploadedKeys(iq) {
  const listNode = iq.content.find(
    (node) => Buffer.isBuffer(node) && binary.unmarshal(Buffer.concat([Buffer.from([0]), node])).tag === 'list'
  );
  const list = binary.unmarshal(Buffer.concat([Buffer.from([0]), listNode]));
  return list.content.length;
}

test('server prekey count distinguishes a real zero from an unavailable answer', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;

    // A genuine zero is a number.
    let pending = client.getServerPreKeyCount();
    let requestId = Object.keys(client.pendingIQs)[0];
    client.handleIQ({ tag: 'iq', attrs: { id: requestId, type: 'result' }, content: [{ tag: 'count', attrs: { value: '0' } }] });
    assert.equal(await pending, 0);

    // An IQ error rejects with a classified, non-zero-implying error.
    pending = client.getServerPreKeyCount();
    requestId = Object.keys(client.pendingIQs)[0];
    client.handleIQ({ tag: 'iq', attrs: { id: requestId, type: 'error' }, content: [{ tag: 'error', attrs: { code: '500' } }] });
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E2EE_PREKEY_COUNT_UNAVAILABLE');
      assert.match(error.message, /prekey count query failed/);
      return true;
    });

    // A response without a count node is unknown, not zero.
    pending = client.getServerPreKeyCount();
    requestId = Object.keys(client.pendingIQs)[0];
    client.handleIQ({ tag: 'iq', attrs: { id: requestId, type: 'result' }, content: [] });
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E2EE_PREKEY_COUNT_UNAVAILABLE');
      assert.match(error.message, /no count node/);
      return true;
    });

    // An unusable count value is unknown, not zero.
    pending = client.getServerPreKeyCount();
    requestId = Object.keys(client.pendingIQs)[0];
    client.handleIQ({ tag: 'iq', attrs: { id: requestId, type: 'result' }, content: [{ tag: 'count', attrs: { value: 'lots' } }] });
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E2EE_PREKEY_COUNT_UNAVAILABLE');
      return true;
    });
  } finally {
    harness.cleanup();
  }
});

test('a prekey upload records the acknowledgment only after the server replies', async () => {
  const harness = makeClient();
  try {
    const { client, store, file } = harness;
    const signedPreKeyId = store.signedPreKey.id;
    let iq = null;

    client.requestIQ = async (request) => {
      iq = request;
      // The private half must already be on disk when the request goes out.
      const onDisk = readStoreFile(file);
      assert.equal(onDisk.signed_pre_keys[signedPreKeyId].priv, store.signedPreKey.priv);
      return { attrs: { type: 'result' } };
    };
    client.getServerPreKeyCount = async () => 50;

    const result = await client.uploadPreKeys(50);

    assert.equal(uploadedSignedPreKeyId(iq), signedPreKeyId);
    assert.equal(countUploadedKeys(iq), 50);
    assert.equal(result.uploaded, 50);
    assert.equal(result.signedPreKeyId, signedPreKeyId);
    assert.equal(result.serverPreKeyCount, 50);
    assert.equal(result.serverCountVerified, true);
    assert.equal(result.rotated, false);
    assert.equal(store.uploadedSignedPreKeyId, signedPreKeyId);
    assert.equal(readStoreFile(file).uploaded_signed_pre_key_id, signedPreKeyId);
    assert.equal(store.signedPreKeyNeedsUpload(), false);
    assert.equal(client.stats.prekeyUploads, 1);
  } finally {
    harness.cleanup();
  }
});

test('a rejected prekey upload never becomes a successful synchronization', async () => {
  const harness = makeClient();
  try {
    const { client, store, file } = harness;
    client.requestIQ = async () => ({ attrs: { type: 'error' } });
    client.getServerPreKeyCount = async () => 50;

    await assert.rejects(client.uploadPreKeys(50), (error) => {
      assert.equal(error.code, 'E2EE_PREKEY_UPLOAD_REJECTED');
      return true;
    });
    assert.equal(store.uploadedSignedPreKeyId, null);
    assert.equal(readStoreFile(file).uploaded_signed_pre_key_id, null);
    assert.equal(store.signedPreKeyNeedsUpload(), true);

    // A transport failure is classified as unavailable, not as success.
    client.requestIQ = async () => {
      throw new Error('E2EE IQ timeout: pk-1');
    };
    await assert.rejects(client.uploadPreKeys(50), (error) => {
      assert.equal(error.code, 'E2EE_PREKEY_UPLOAD_UNAVAILABLE');
      return true;
    });
    assert.equal(store.uploadedSignedPreKeyId, null);
  } finally {
    harness.cleanup();
  }
});

test('an acknowledged upload reports an unverified server count when the count query fails', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    client.requestIQ = async () => ({ attrs: { type: 'result' } });
    client.getServerPreKeyCount = async () => {
      const error = new Error('E2EE prekey count query failed: socket closed');
      error.code = 'E2EE_PREKEY_COUNT_UNAVAILABLE';
      throw error;
    };

    const result = await client.uploadPreKeys(20);
    assert.equal(result.serverPreKeyCount, null);
    assert.equal(result.serverCountVerified, false);
    assert.equal(result.prekeyPoolHealthy, null, 'an unreadable count is unknown, never "low"');
    assert.equal(result.countErrorCode, 'E2EE_PREKEY_COUNT_UNAVAILABLE');
    // The acknowledgment itself is proof of upload, so the marker is set.
    assert.equal(store.uploadedSignedPreKeyId, store.signedPreKey.id);
  } finally {
    harness.cleanup();
  }
});

test('an acknowledged upload with a still-low server count reports a low pool without faking success', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    client.requestIQ = async () => ({ attrs: { type: 'result' } });
    let countQueries = 0;
    client.getServerPreKeyCount = async () => {
      countQueries += 1;
      return 2;
    };

    // The acknowledgment proves the signed prekey is published, so the upload
    // itself resolves - but the low pool is reported, never swallowed.
    const result = await client.uploadPreKeys(50);
    assert.equal(result.uploaded, 50);
    assert.equal(result.serverPreKeyCount, 2);
    assert.equal(result.serverCountVerified, true);
    assert.equal(result.prekeyPoolHealthy, false, 'a verified low pool must never read as healthy');
    assert.equal(countQueries, 3, 'the count is observed a bounded number of times before concluding');
    // The server acknowledged this signed prekey, so that fact is recorded.
    assert.equal(store.uploadedSignedPreKeyId, store.signedPreKey.id);
    // And synchronization still reports the degraded pool.
    const state = await client.syncPreKeys();
    assert.equal(state.synchronized, true);
    assert.equal(state.prekeyPoolHealthy, false);
    assert.equal(state.pool.verified, true);
    assert.equal(state.pool.count, 2);
  } finally {
    harness.cleanup();
  }
});

test('a low pool is re-read after an upload before it is reported', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    client.requestIQ = async () => ({ attrs: { type: 'result' } });
    const counts = [1, 1, 50];
    client.getServerPreKeyCount = async () => counts.shift();

    // The acknowledgment and the pool count are separate server-side reads, so a
    // single low reading straight after an acknowledgment is not yet proof.
    const result = await client.uploadPreKeys(50);
    assert.equal(result.serverCountVerified, true);
    assert.equal(result.serverPreKeyCount, 50);
    assert.equal(result.prekeyPoolHealthy, true);
    assert.equal(result.poolObservedAttempts, 3);
  } finally {
    harness.cleanup();
  }
});

test('an upload refuses to run without a connected socket', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    client.socket = null;
    await assert.rejects(client.uploadPreKeys(10), (error) => {
      assert.equal(error.code, 'E2EE_PREKEY_UPLOAD_UNAVAILABLE');
      return true;
    });
  } finally {
    harness.cleanup();
  }
});

test('synchronization does nothing when the pool is healthy and the signed prekey is acknowledged', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    store.markSignedPreKeyUploaded(store.signedPreKey.id);
    let uploads = 0;
    client.getServerPreKeyCount = async () => 60;
    client.uploadPreKeys = async () => {
      uploads += 1;
      return { uploaded: 1, signedPreKeyId: store.signedPreKey.id, serverPreKeyCount: 60, serverCountVerified: true };
    };

    const state = await client.syncPreKeys();
    assert.equal(uploads, 0);
    assert.equal(state.synchronized, true);
    assert.equal(state.action, 'none');
    assert.equal(state.serverPreKeyCount, 60);
    assert.equal(state.serverCountVerified, true);
    assert.equal(state.signedPreKeyId, store.signedPreKey.id);
    assert.equal(client.prekeyState, state);
  } finally {
    harness.cleanup();
  }
});

test('replenishing an empty pool reuses the current signed prekey', async () => {
  const harness = makeClient();
  try {
    const { client, store, file } = harness;
    const originalId = store.signedPreKey.id;
    const originalPriv = store.signedPreKey.priv;
    // The signed prekey is already published; the only outstanding need is the
    // empty one-time pool.
    store.markSignedPreKeyUploaded(originalId);
    let iq = null;
    client.requestIQ = async (request) => {
      if (request.attrs.type === 'get') return { attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: '0' } }] };
      iq = request;
      return { attrs: { type: 'result' } };
    };
    // After the upload the server reports the replenished pool.
    let counts = 0;
    const originalCount = client.getServerPreKeyCount.bind(client);
    client.getServerPreKeyCount = async () => {
      counts += 1;
      return counts === 1 ? 0 : 50;
    };

    const state = await client.syncPreKeys();

    assert.equal(state.synchronized, true);
    assert.equal(state.action, 'replenish');
    assert.equal(uploadedSignedPreKeyId(iq), originalId);
    assert.equal(countUploadedKeys(iq), 50);
    assert.equal(store.signedPreKey.id, originalId, 'synchronization must not rotate the signed prekey');
    assert.equal(store.signedPreKey.priv, originalPriv);
    assert.equal(readStoreFile(file).uploaded_signed_pre_key_id, originalId);
    assert.equal(store.signedPreKeyNeedsUpload(), false);
    assert.ok(originalCount);

    const second = await client.syncPreKeys();
    assert.equal(second.action, 'none');
  } finally {
    harness.cleanup();
  }
});

test('publishing a replaced signed prekey keeps the pool and does not rotate again', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    const previous = store.signedPreKey.id;
    store.rotateSignedPreKey();
    const rotated = store.signedPreKey.id;
    assert.equal(store.signedPreKeyNeedsUpload(), true);

    const uploads = [];
    client.getServerPreKeyCount = async () => 55;
    const realUpload = client.uploadPreKeys.bind(client);
    client.requestIQ = async (request) => {
      uploads.push(request);
      return request.attrs.type === 'get'
        ? { attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: '55' } }] }
        : { attrs: { type: 'result' } };
    };

    const state = await client.syncPreKeys();
    assert.equal(state.synchronized, true);
    assert.equal(state.action, 'upload-signed-prekey');
    assert.equal(uploads.length, 1, 'only the upload uses an IQ; the count query is stubbed');
    assert.equal(uploadedSignedPreKeyId(uploads[0]), rotated);
    // Publishing the signed prekey always ships a full one-time batch so it can
    // never shrink the pool, even when the pool was healthy beforehand.
    assert.equal(countUploadedKeys(uploads[0]), 50);
    assert.equal(state.prekeyPoolHealthy, true);
    assert.equal(store.signedPreKeyNeedsUpload(), false);
    assert.equal(store.getSignedPreKeyById(previous).priv.length > 0, true);
    assert.ok(realUpload);
  } finally {
    harness.cleanup();
  }
});

test('concurrent synchronization requests share one upload', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    let countQueries = 0;
    let uploads = 0;
    let releaseUpload;
    client.getServerPreKeyCount = async () => {
      countQueries += 1;
      return 0;
    };
    client.uploadPreKeys = () => {
      uploads += 1;
      return new Promise((resolve) => {
        releaseUpload = () => {
          store.markSignedPreKeyUploaded(store.signedPreKey.id);
          resolve({ uploaded: 50, signedPreKeyId: store.signedPreKey.id, serverPreKeyCount: 50, serverCountVerified: true });
        };
      });
    };

    const first = client.syncPreKeys();
    const second = client.syncPreKeys();
    assert.equal(first, second, 'concurrent calls must return the same promise');
    await flush(4);
    assert.equal(uploads, 1);
    assert.equal(countQueries, 1);
    releaseUpload();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a, b);
    assert.equal(a.synchronized, true);
    assert.equal(client.prekeySyncPromise, null, 'the in-flight promise is cleared afterwards');
  } finally {
    harness.cleanup();
  }
});

test('synchronization fails cleanly when the server count and the upload are both unavailable', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    client.getServerPreKeyCount = async () => {
      const error = new Error('E2EE prekey count query failed: WebSocket closed');
      error.code = 'E2EE_PREKEY_COUNT_UNAVAILABLE';
      throw error;
    };
    client.uploadPreKeys = async () => {
      const error = new Error('E2EE socket is not connected; prekeys were not uploaded');
      error.code = 'E2EE_PREKEY_UPLOAD_UNAVAILABLE';
      throw error;
    };

    const state = await client.syncPreKeys({ attempts: 3 });
    assert.equal(state.synchronized, false);
    assert.equal(state.action, 'failed');
    assert.equal(state.attempts, 3);
    assert.equal(state.error.code, 'E2EE_PREKEY_UPLOAD_UNAVAILABLE');
    assert.equal(client.prekeyState, state);
    assert.equal(client.stats.prekeySyncs, 0);
    assert.equal(store.uploadedSignedPreKeyId, null);
    assert.equal(store.signedPreKey.id, 1, 'a failed synchronization must not rotate keys');
  } finally {
    harness.cleanup();
  }
});

test('synchronization retries a transient failure and then succeeds', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    let countCalls = 0;
    client.getServerPreKeyCount = async () => {
      countCalls += 1;
      if (countCalls === 1) {
        const error = new Error('E2EE prekey count query failed: E2EE IQ timeout');
        error.code = 'E2EE_PREKEY_COUNT_UNAVAILABLE';
        throw error;
      }
      return 50;
    };
    let uploadCalls = 0;
    client.requestIQ = async () => {
      uploadCalls += 1;
      if (uploadCalls === 1) throw new Error('E2EE socket write failed');
      return { attrs: { type: 'result' } };
    };

    const state = await client.syncPreKeys({ attempts: 2 });
    assert.equal(state.synchronized, true);
    assert.equal(state.attempts, 2);
    assert.equal(uploadCalls, 2);
    assert.equal(store.uploadedSignedPreKeyId, store.signedPreKey.id);
  } finally {
    harness.cleanup();
  }
});

test('a non-transient synchronization failure is not retried', async () => {
  const harness = makeClient();
  try {
    const { client } = harness;
    let calls = 0;
    client.getServerPreKeyCount = async () => {
      calls += 1;
      const error = new Error('E2EE device store is corrupt');
      error.code = 'E2EE_DEVICE_STORE_INVALID';
      throw error;
    };
    const state = await client.syncPreKeys({ attempts: 5 });
    assert.equal(state.synchronized, false);
    assert.equal(state.attempts, 1);
    assert.equal(calls, 1);
    assert.equal(state.error.code, 'E2EE_DEVICE_STORE_INVALID');
  } finally {
    harness.cleanup();
  }
});

test('an aged signed prekey is rotated before it is uploaded and older keys are kept', async () => {
  const harness = makeClient();
  try {
    const { client, store, file } = harness;
    const old = store.signedPreKey;
    old.createdAt = Date.now() - 8 * DAY_MS;
    store.signedPreKeys[old.id] = old;
    store.save();
    store.markSignedPreKeyUploaded(old.id);

    const uploads = [];
    client.getServerPreKeyCount = async () => 50;
    client.requestIQ = async (request) => {
      uploads.push(request);
      return { attrs: { type: 'result' } };
    };

    const state = await client.syncPreKeys();
    assert.equal(state.action, 'rotate-and-upload');
    assert.equal(store.signedPreKey.id, old.id + 1);
    assert.equal(state.signedPreKeyId, old.id + 1);
    assert.equal(uploadedSignedPreKeyId(uploads[0]), old.id + 1);
    // A rotation upload carries the new signed prekey plus a full one-time batch,
    // so rotating can never leave the pool below the target.
    assert.equal(countUploadedKeys(uploads[0]), 50);
    assert.equal(state.prekeyPoolHealthy, true);
    // The old private key is still available for messages that reference it.
    const reloaded = DeviceStore.fromFile(file);
    assert.equal(reloaded.getSignedPreKeyById(old.id).priv, old.priv);
    assert.equal(reloaded.uploadedSignedPreKeyId, old.id + 1);
  } finally {
    harness.cleanup();
  }
});

test('an unknown server count triggers an upload without pretending the pool was empty', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    let uploads = 0;
    client.getServerPreKeyCount = async () => {
      const error = new Error('E2EE prekey count query failed: timeout');
      error.code = 'E2EE_PREKEY_COUNT_UNAVAILABLE';
      throw error;
    };
    client.uploadPreKeys = async (count) => {
      uploads += 1;
      store.markSignedPreKeyUploaded(store.signedPreKey.id);
      return {
        uploaded: count,
        signedPreKeyId: store.signedPreKey.id,
        serverPreKeyCount: null,
        serverCountVerified: false,
        prekeyPoolHealthy: null,
      };
    };

    const state = await client.syncPreKeys();
    assert.equal(uploads, 1);
    assert.equal(state.synchronized, true);
    assert.equal(state.serverPreKeyCount, null);
    assert.equal(state.serverCountVerified, false);
    assert.equal(state.prekeyPoolHealthy, null);
    assert.equal(state.pool.verified, false);
  } finally {
    harness.cleanup();
  }
});

test('the first synchronization publishes the signed prekey even when the pool is healthy', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    let uploads = [];
    client.getServerPreKeyCount = async () => 60;
    client.uploadPreKeys = async (count) => {
      uploads.push(count);
      store.markSignedPreKeyUploaded(store.signedPreKey.id);
      return { uploaded: count, signedPreKeyId: store.signedPreKey.id, serverPreKeyCount: 60, serverCountVerified: true };
    };

    const state = await client.syncPreKeys();
    assert.deepEqual(uploads, [50], 'publishing the signed prekey ships a full one-time batch');
    assert.equal(state.action, 'upload-signed-prekey');
    assert.equal(store.uploadedSignedPreKeyId, store.signedPreKey.id);

    const again = await client.syncPreKeys();
    assert.deepEqual(uploads, [50], 'a second synchronization must not upload again');
    assert.equal(again.action, 'none');
  } finally {
    harness.cleanup();
  }
});

test('startup readiness reports prekey synchronization separately from the socket', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    const frames = [];
    client.sendNode = async (node) => {
      frames.push(node);
    };
    client.startHeartbeat = () => {};

    client.syncPreKeys = async () => {
      store.markSignedPreKeyUploaded(store.signedPreKey.id);
      return {
        synchronized: true,
        at: Date.now(),
        attempts: 1,
        action: 'upload-signed-prekey',
        signedPreKeyId: store.signedPreKey.id,
        serverAcknowledgedSignedPreKeyId: store.signedPreKey.id,
        serverPreKeyCount: 50,
        serverCountVerified: true,
        error: null,
      };
    };
    const result = await client._completeHandshake();
    assert.equal(result.connected, true);
    assert.equal(result.prekeySynchronized, true);
    assert.equal(result.serverAcknowledgedSignedPreKeyId, store.signedPreKey.id);
    assert.equal(frames.length, 3, 'presence, initial sync state, and active stream are sent');
    assert.equal(client.connectResult, result);

    // A failed synchronization must not be reported as ready.
    client.syncPreKeys = async () => ({
      synchronized: false,
      at: Date.now(),
      attempts: 3,
      action: 'failed',
      serverPreKeyCount: null,
      serverCountVerified: false,
      error: { code: 'E2EE_PREKEY_UPLOAD_UNAVAILABLE', message: 'no socket' },
    });
    const degraded = await client._completeHandshake();
    assert.equal(degraded.connected, true);
    assert.equal(degraded.prekeySynchronized, false);
    assert.equal(degraded.prekeySync.error.code, 'E2EE_PREKEY_UPLOAD_UNAVAILABLE');

    const status = client.getStatus();
    assert.equal(status.prekeySynchronized, false);
    // The acknowledgment from the earlier success is still recorded, but the
    // last synchronization failed and nothing proved what the server serves.
    assert.equal(status.serverAcknowledgedSignedPreKeyId, store.signedPreKey.id);
    assert.equal(status.serverSignedPreKeyVerified, null);
  } finally {
    harness.cleanup();
  }
});

test('the E2EE status view never contains key material', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    store.markSignedPreKeyUploaded(store.signedPreKey.id);
    client.getServerPreKeyCount = async () => 50;
    const state = await client.syncPreKeys();
    assert.equal(state.action, 'none');
    const status = client.getStatus();
    const serialized = JSON.stringify(status);
    assert.equal(serialized.includes(store.signedPreKey.priv), false);
    assert.equal(serialized.includes(store.signedPreKey.pub), false);
    assert.equal(serialized.includes(store.identityKeyPair.priv.toString('base64')), false);
    assert.equal(status.deviceId, 0);
    assert.equal(status.connected, false);
  } finally {
    harness.cleanup();
  }
});

test('a PreKeyLow notification replenishes a full batch and never rotates the signed prekey', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    const published = store.signedPreKey.id;
    store.markSignedPreKeyUploaded(published);
    client.sendAck = () => {};
    const uploads = [];
    client.requestIQ = async (request) => {
      if (request.attrs.type === 'get') {
        return { attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: '60' } }] };
      }
      uploads.push(request);
      return { attrs: { type: 'result' } };
    };
    // The server reports a healthy pool but asks for a refill anyway: WA Web
    // uploads on the presence of <count>, so the notification is authoritative.
    client.handleNotification({
      tag: 'notification',
      attrs: { id: 'n-1', type: 'encrypt', from: 's.whatsapp.net' },
      content: [{ tag: 'count', attrs: { value: '60' } }],
    });
    assert.ok(client.prekeySyncPromise, 'the notification starts exactly one synchronization');
    const state = await client.prekeySyncPromise;

    assert.equal(uploads.length, 1, 'a notification uploads even when the pool looked healthy');
    assert.equal(countUploadedKeys(uploads[0]), 50, 'the refill is a full batch');
    assert.equal(uploadedSignedPreKeyId(uploads[0]), published);
    assert.equal(store.signedPreKey.id, published, 'a notification must not rotate the signed prekey');
    assert.equal(state.synchronized, true);
  } finally {
    harness.cleanup();
  }
});

test('a burst of PreKeyLow notifications is rate limited instead of generating batches back to back', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    store.markSignedPreKeyUploaded(store.signedPreKey.id);
    client.sendAck = () => {};
    let uploads = 0;
    client.requestIQ = async (request) => {
      if (request.attrs.type === 'get') {
        return { attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: '55' } }] };
      }
      uploads += 1;
      return { attrs: { type: 'result' } };
    };
    const notification = () => ({
      tag: 'notification',
      attrs: { id: 'n-' + Math.random(), type: 'encrypt', from: 's.whatsapp.net' },
      content: [{ tag: 'count', attrs: { value: '1' } }],
    });

    client.handleNotification(notification());
    await client.prekeySyncPromise;
    assert.equal(uploads, 1);

    // Immediately afterwards the notification is inside the rate-limit window.
    client.handleNotification(notification());
    assert.equal(client.prekeySyncPromise, null, 'no second synchronization is started');
    await flush();
    assert.equal(uploads, 1);

    // Once the window has passed, the next notification is acted on again.
    client.lastPreKeyLowAt = Date.now() - 60000;
    client.handleNotification(notification());
    await client.prekeySyncPromise;
    assert.equal(uploads, 2);
  } finally {
    harness.cleanup();
  }
});

test('readiness recovers after a failed synchronization and reports each state honestly', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    let failing = true;
    let pool = 0;
    client.getServerPreKeyCount = async () => pool;
    // The pool is empty before the upload and full afterwards, as the server
    // would report it.
    client.requestIQ = async (request) => {
      if (failing) throw new Error('E2EE socket write failed');
      if (request.attrs.type === 'set') pool = 50;
      return { attrs: { type: 'result' } };
    };

    const failed = await client.syncPreKeys({ attempts: 1 });
    assert.equal(failed.synchronized, false);
    assert.equal(failed.action, 'failed');
    assert.equal(failed.error.code, 'E2EE_PREKEY_UPLOAD_UNAVAILABLE');
    assert.equal(store.uploadedSignedPreKeyId, null, 'a failed upload publishes nothing');
    assert.equal(client.getStatus().prekeySynchronized, false);
    assert.equal(client.getStatus().lastError.code, 'E2EE_PREKEY_UPLOAD_UNAVAILABLE');

    // The next attempt (timer, reconnect, or notification) succeeds.
    failing = false;
    const recovered = await client.syncPreKeys({ attempts: 1 });
    assert.equal(recovered.synchronized, true);
    assert.equal(recovered.attempts, 1);
    assert.equal(store.uploadedSignedPreKeyId, store.signedPreKey.id);
    const status = client.getStatus();
    assert.equal(status.prekeySynchronized, true);
    assert.equal(status.prekeyPoolHealthy, true);
    assert.equal(status.prekeyPool.count, 50);
    assert.equal(status.prekeyPool.verified, true);
  } finally {
    harness.cleanup();
  }
});

test('the handshake result reports the one-time pool separately from the published signed prekey', async () => {
  const harness = makeClient();
  try {
    const { client, store } = harness;
    client.sendNode = async () => {};
    client.startHeartbeat = () => {};
    client.syncPreKeys = async () => {
      store.markSignedPreKeyUploaded(store.signedPreKey.id);
      const state = {
        synchronized: true,
        at: Date.now(),
        attempts: 1,
        action: 'replenish',
        signedPreKeyId: store.signedPreKey.id,
        prekeyPoolHealthy: false,
        pool: { healthy: false, count: 1, verified: true },
        serverPreKeyCount: 1,
        serverCountVerified: true,
        error: null,
      };
      client.prekeyState = state;
      return state;
    };

    const result = await client._completeHandshake();
    assert.equal(result.connected, true, 'the socket is up');
    assert.equal(result.prekeySynchronized, true, 'the signed prekey is published, so encryption works');
    assert.equal(result.prekeyPoolHealthy, false, 'a low pool is never reported as healthy');
    assert.equal(result.prekeyPool.count, 1);
    assert.equal(result.prekeyPool.verified, true);
    assert.equal(client.getStatus().prekeyPoolHealthy, false);
  } finally {
    harness.cleanup();
  }
});
