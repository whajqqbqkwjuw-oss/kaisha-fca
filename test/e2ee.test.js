'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createE2EEAdapter } = require('../src/e2ee/adapter');
const { DeviceStore } = require('../src/e2ee/store');
const { createSession } = require('../src/session');
const { loadConfig } = require('../src/config');
const { VALID_EVENTS } = require('../src/events');
const cryptoUtils = require('../src/e2ee/crypto');
const signal = require('../src/e2ee/signal');
const proto = require('../src/e2ee/proto');
const binary = require('../src/e2ee/binary');
const e2eeClient = require('../src/e2ee/client');
const { WebSocketServer } = require('ws');
const createWebSocketStream = require('../src/e2ee/websocket');

function makeSession() {
  return createSession({
    userID: '100000000000001',
    dtsg: 'csrf-token',
    siteData: 'site-token',
    cookies: { c_user: '100000000000001', xs: 'session-token' },
    cookieDetails: [
      { name: 'c_user', value: '100000000000001', domain: 'facebook.com', hostOnly: false, path: '/' },
      { name: 'xs', value: 'session-token', domain: 'facebook.com', hostOnly: false, path: '/' },
    ],
  });
}

function makeHttpClient() {
  let records = makeSession().data.cookieDetails;
  return {
    getCookieRecords() { return records.map((record) => ({ ...record })); },
    getCookies() {
      return Object.fromEntries(records.map((record) => [record.name, record.value]));
    },
    setCookieRecords(next) { records = next.map((record) => ({ ...record })); },
    async post() { return { status: 200, data: '{}' }; },
    async request() { return { status: 200, data: '{}' }; },
  };
}

test('E2EE adapter scopes session cookies and synchronizes cookie updates', () => {
  const session = makeSession();
  const httpClient = makeHttpClient();
  const adapter = createE2EEAdapter({
    session,
    httpClient,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    devicePath: path.join(os.tmpdir(), 'kaisha-e2ee-test-device.json'),
  });

  assert.equal(
    adapter.context.jar.getCookies('https://www.facebook.com').join('; '),
    'c_user=100000000000001; xs=session-token'
  );
  assert.equal(adapter.context.jar.getCookies('https://www.messenger.com').length, 0);

  adapter.context.jar.setCookie(
    'datr=browser-cookie; Domain=.facebook.com; Path=/; Secure',
    'https://www.facebook.com/'
  );
  assert.equal(
    adapter.context.jar.getCookies('https://www.facebook.com').map((cookie) => cookie.key).includes('datr'),
    true
  );
  assert.equal(session.data.cookies.datr, 'browser-cookie');
  adapter.client.disconnect();
});

test('E2EE device store persists identity keys with owner-only file permissions', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-store-'));
  const file = path.join(directory, 'e2ee_device.json');
  try {
    const first = DeviceStore.fromFile(file);
    const identity = first.identityPublic().toString('base64');
    const stats = fs.statSync(file);
    assert.equal(stats.mode & 0o777, 0o600);

    const second = DeviceStore.fromFile(file);
    assert.equal(second.identityPublic().toString('base64'), identity);
    assert.equal(second.noiseKeyPriv.toString('base64'), first.noiseKeyPriv.toString('base64'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('E2EE signed prekey rotation persists private keys before server use', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-signed-prekey-'));
  const file = path.join(directory, 'e2ee_device.json');
  try {
    const first = DeviceStore.fromFile(file);
    const original = first.signedPreKey;
    const rotated = first.rotateSignedPreKey();

    assert.equal(rotated.id, original.id + 1);
    assert.equal(first.getSignedPreKeyById(original.id).priv, original.priv);
    assert.equal(first.getSignedPreKeyById(rotated.id).priv, rotated.priv);

    const restored = DeviceStore.fromFile(file);
    assert.equal(restored.signedPreKey.id, rotated.id);
    assert.equal(restored.getSignedPreKeyById(original.id).priv, original.priv);
    assert.equal(restored.getSignedPreKeyById(rotated.id).priv, rotated.priv);
    assert.equal(
      cryptoUtils.xeddsaVerify(
        restored.identityPublic(),
        Buffer.concat([Buffer.from([5]), Buffer.from(restored.signedPreKey.pub, 'base64')]),
        Buffer.from(restored.signedPreKey.signature, 'base64')
      ),
      true
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('E2EE prekey upload waits for server acknowledgment and verifies server count', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-upload-ack-'));
  const file = path.join(directory, 'e2ee_device.json');
  try {
    const store = DeviceStore.fromFile(file);
    const client = new e2eeClient.E2EEClient({ globalOptions: {} }, {});
    const sentFrames = [];
    client.store = store;
    client.socket = { sendFrame(frame) { sentFrames.push(Buffer.from(frame)); } };
    client.getServerPreKeyCount = async () => 50;

    const upload = client.uploadPreKeys(50);
    const requestIds = Object.keys(client.pendingIQs);
    assert.equal(requestIds.length, 1);
    assert.equal(sentFrames.length, 1);
    assert.equal(store.signedPreKey.id, 2);
    assert.equal(DeviceStore.fromFile(file).getSignedPreKeyById(2).priv, store.signedPreKey.priv);

    client.handleIQ({ tag: 'iq', attrs: { id: requestIds[0], type: 'result' }, content: [] });
    const result = await upload;
    assert.deepEqual(result, { uploaded: 50, signedPreKeyId: 2, serverPreKeyCount: 50 });
    assert.equal(store.uploadedSignedPreKeyId, 2);
    assert.equal(DeviceStore.fromFile(file).uploadedSignedPreKeyId, 2);
    assert.equal(Object.keys(client.pendingIQs).length, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('E2EE prekey replenishment reuses the current signed prekey when rotation is disabled', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-upload-reuse-signed-'));
  try {
    const store = DeviceStore.fromFile(path.join(directory, 'e2ee_device.json'));
    const client = new e2eeClient.E2EEClient({ globalOptions: {} }, {});
    const originalSignedPreKey = store.signedPreKey;
    let uploadedIQ = null;
    client.store = store;
    client.requestIQ = async (iq) => {
      uploadedIQ = iq;
      return { attrs: { type: 'result' } };
    };
    client.getServerPreKeyCount = async () => 50;

    const result = await client.uploadPreKeys(50, false);

    assert.equal(store.signedPreKey.id, originalSignedPreKey.id);
    assert.equal(store.signedPreKey.priv, originalSignedPreKey.priv);
    assert.equal(store.uploadedSignedPreKeyId, originalSignedPreKey.id);
    assert.equal(result.signedPreKeyId, originalSignedPreKey.id);
    assert.ok(uploadedIQ.content.some((node) => Buffer.isBuffer(node) && binary.unmarshal(Buffer.concat([Buffer.from([0]), node])).tag === 'skey'));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('E2EE prekey upload rejects a server IQ error instead of reporting success', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-upload-error-'));
  try {
    const store = DeviceStore.fromFile(path.join(directory, 'e2ee_device.json'));
    const client = new e2eeClient.E2EEClient({ globalOptions: {} }, {});
    client.store = store;
    client.socket = { sendFrame() {} };
    client.getServerPreKeyCount = async () => 50;

    const upload = client.uploadPreKeys(50);
    const requestId = Object.keys(client.pendingIQs)[0];
    client.handleIQ({
      tag: 'iq',
      attrs: { id: requestId, type: 'error' },
      content: [{ tag: 'error', attrs: { code: '500' } }],
    });
    await assert.rejects(upload, /E2EE IQ error/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('E2EE signed-prekey synchronization runs even when the one-time-prekey pool is healthy', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-signed-sync-'));
  try {
    const store = DeviceStore.fromFile(path.join(directory, 'e2ee_device.json'));
    const client = new e2eeClient.E2EEClient({ globalOptions: {} }, {});
    client.store = store;
    client.getServerPreKeyCount = async () => 60;
    const uploads = [];
    client.uploadPreKeys = async (count) => {
      uploads.push(count);
      store.uploadedSignedPreKeyId = store.signedPreKey.id;
      store.save();
      return { uploaded: count, signedPreKeyId: store.signedPreKey.id, serverPreKeyCount: 60 };
    };

    await client.syncPreKeys();
    assert.deepEqual(uploads, [1]);
    assert.equal(store.uploadedSignedPreKeyId, store.signedPreKey.id);

    await client.syncPreKeys();
    assert.deepEqual(uploads, [1]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('E2EE signed-prekey synchronization deduplicates concurrent requests', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-e2ee-signed-sync-race-'));
  try {
    const store = DeviceStore.fromFile(path.join(directory, 'e2ee_device.json'));
    const client = new e2eeClient.E2EEClient({ globalOptions: {} }, {});
    client.store = store;
    client.getServerPreKeyCount = async () => 60;
    let uploads = 0;
    let releaseUpload;
    client.uploadPreKeys = () => {
      uploads += 1;
      return new Promise((resolve) => {
        releaseUpload = () => {
          store.uploadedSignedPreKeyId = store.signedPreKey.id;
          resolve({ signedPreKeyId: store.signedPreKey.id });
        };
      });
    };

    const first = client.syncPreKeys();
    const second = client.syncPreKeys();
    assert.equal(first, second);
    await Promise.resolve();
    assert.equal(uploads, 1);
    releaseUpload();
    await Promise.all([first, second]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('E2EE configuration defaults to enabled with a private device file path', () => {
  const config = loadConfig({ health: { enabled: false } });
  assert.equal(config.e2eeEnabled, true);
  assert.match(config.e2eeDevicePath, /e2ee_device\.json$/);
  assert.throws(() => loadConfig({ e2eeEnabled: 'true' }), /e2eeEnabled/);
  assert.throws(() => loadConfig({ e2eeDevicePath: '' }), /e2eeDevicePath/);
});


test('Signal Protocol decrypts first prekey and subsequent ratchet messages', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-signal-roundtrip-'));
  try {
    const sender = DeviceStore.fromFile(path.join(directory, 'sender.json'));
    const receiver = DeviceStore.fromFile(path.join(directory, 'receiver.json'));
    const preKey = receiver.generatePreKeys(1)[0];
    const signed = receiver.signedPreKey;
    const bundle = {
      registrationId: receiver.registrationId,
      deviceId: 0,
      identityKey: receiver.identityPublic(),
      signedPreKey: {
        keyId: signed.id,
        publicKey: Buffer.concat([Buffer.from([5]), Buffer.from(signed.pub, 'base64')]),
        signature: Buffer.from(signed.signature, 'base64'),
      },
      preKey: {
        keyId: preKey.id,
        publicKey: Buffer.concat([Buffer.from([5]), preKey.pub]),
      },
    };
    const senderJid = '100.0@msgr';
    const receiverJid = '200.0@msgr';
    signal.establishSession(sender, receiverJid, bundle);

    const first = signal.encrypt(sender, receiverJid, Buffer.from('first encrypted message'));
    assert.equal(first.type, 'pkmsg');
    assert.equal(
      signal.decryptPreKey(receiver, senderJid, first.ciphertext).toString(),
      'first encrypted message'
    );

    const second = signal.encrypt(sender, receiverJid, Buffer.from('ratchet message'));
    assert.equal(second.type, 'msg');
    assert.equal(
      signal.decryptMessage(receiver, senderJid, second.ciphertext).toString(),
      'ratchet message'
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('XEdDSA signatures verify and reject tampered messages', () => {
  const key = cryptoUtils.generateKeyPair();
  const message = Buffer.from('Kaisha E2EE signature test');
  const signature = cryptoUtils.xeddsaSign(key.priv, message);
  assert.equal(cryptoUtils.xeddsaVerify(key.pub, message, signature), true);
  assert.equal(cryptoUtils.xeddsaVerify(key.pub, Buffer.from('tampered'), signature), false);
});


function messageKey(id, fromMe) {
  return new proto.ProtoWriter()
    .string(1, '100@msgr')
    .varint(2, fromMe)
    .string(3, id)
    .build();
}

function consumerApp(content) {
  const consumerPayload = new proto.ProtoWriter().bytes(1, content).build();
  return new proto.ProtoWriter().bytes(1, consumerPayload).build();
}

function transportFor(app) {
  const application = e2eeClient.encodeMessageApplication(app);
  return e2eeClient.encodeMessageTransport({ messageApp: application.messageApp });
}

function decodeConsumer(app) {
  return e2eeClient.decodeConsumerText(transportFor(app));
}

test('E2EE consumer decoder parses text, reactions, edits, and revokes', () => {
  const text = new proto.ProtoWriter().string(1, 'decrypted text').build();
  const textContent = new proto.ProtoWriter().bytes(1, text).build();
  assert.equal(decodeConsumer(consumerApp(textContent)).text, 'decrypted text');

  const targetID = '1234567890123';
  const reaction = new proto.ProtoWriter()
    .bytes(1, messageKey(targetID, 1))
    .string(2, 'like')
    .uint64(4, 1234)
    .build();
  const reactionContent = new proto.ProtoWriter().bytes(16, reaction).build();
  const decodedReaction = decodeConsumer(consumerApp(reactionContent));
  assert.equal(decodedReaction.kind, 'reaction');
  assert.equal(decodedReaction.reaction.targetMessageID, targetID);
  assert.equal(decodedReaction.reaction.text, 'like');

  const editedText = new proto.ProtoWriter().string(1, 'updated').build();
  const edit = new proto.ProtoWriter()
    .bytes(1, messageKey(targetID, 1))
    .bytes(2, editedText)
    .uint64(3, 5678)
    .build();
  const editContent = new proto.ProtoWriter().bytes(19, edit).build();
  const decodedEdit = decodeConsumer(consumerApp(editContent));
  assert.equal(decodedEdit.kind, 'edit');
  assert.equal(decodedEdit.edit.text, 'updated');

  const revokeKey = new proto.ProtoWriter().varint(2, 1).string(3, targetID).build();
  const x4 = new proto.ProtoWriter().bytes(1, revokeKey).build();
  const x3 = new proto.ProtoWriter().bytes(1, x4).build();
  const x2 = new proto.ProtoWriter().bytes(2, x3).build();
  const x1 = new proto.ProtoWriter().bytes(1, x2).build();
  const payloadSubProtocol = new proto.ProtoWriter().bytes(1, x1).build();
  const appPayload = new proto.ProtoWriter().bytes(4, payloadSubProtocol).build();
  const messageApp = new proto.ProtoWriter().bytes(1, appPayload).build();
  const decodedRevoke = e2eeClient.decodeConsumerText(
    e2eeClient.encodeMessageTransport({ messageApp })
  );
  assert.equal(decodedRevoke.kind, 'revoke');
  assert.equal(decodedRevoke.revoke.targetMessageID, targetID);
});

test('E2EE event mapper creates normalized reaction, edit, and unsend events', () => {
  const client = new e2eeClient.E2EEClient({
    userID: '200',
    globalOptions: { listenEvents: true },
  }, {});
  client.store = {
    history: {
      '100': [{ messageID: 'target', threadID: '100', senderID: '100', timestamp: 123, body: 'old body' }],
    },
    save() {},
  };

  const reaction = client.buildE2EEEvent({
    kind: 'reaction',
    reaction: { targetMessageID: 'target', text: 'like', timestamp: 1 },
  }, '100', '100');
  assert.equal(reaction.type, 'message_reaction');
  assert.equal(reaction.messageID, 'target');
  assert.equal(reaction.reaction, 'like');

  const edit = client.buildE2EEEvent({
    kind: 'edit',
    edit: { targetMessageID: 'target', text: 'new body', timestamp: 999 },
  }, '100', '100');
  assert.equal(edit.type, 'message_edit');
  assert.equal(edit.body, 'new body');
  assert.equal(edit.previousBody, 'old body');
  assert.equal(client.store.history['100'][0].body, 'new body');

  const unsend = client.buildE2EEEvent({
    kind: 'revoke',
    revoke: { targetMessageID: 'target' },
  }, '100', '100');
  assert.equal(unsend.type, 'message_unsend');
  assert.equal(unsend.messageID, 'target');
});


test('E2EE WebSocket stream buffers writes until open and reads frames', async () => {
  const server = new WebSocketServer({ port: 0 });
  let stream;

  try {
    await new Promise((resolve) => server.once('listening', resolve));
    server.on('connection', (socket) => {
      socket.on('message', (data) => socket.send(data));
    });

    const address = server.address();
    stream = createWebSocketStream(`ws://127.0.0.1:${address.port}`, {
      perMessageDeflate: false,
    });

    const response = new Promise((resolve, reject) => {
      stream.once('data', resolve);
      stream.once('error', reject);
    });
    stream.write(Buffer.from('noise-handshake-frame'));

    let timeout;
    const timeoutPromise = new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error('E2EE WebSocket stream test timed out')),
        5_000
      );
    });
    const frame = await Promise.race([response, timeoutPromise]);
    clearTimeout(timeout);
    assert.equal(frame.toString(), 'noise-handshake-frame');

    const closed = new Promise((resolve) => stream.once('close', resolve));
    stream.end();
    await closed;
  } finally {
    if (stream && !stream.destroyed) stream.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('E2EE public event names are registered', () => {
  assert.equal(VALID_EVENTS.has('e2ee:connected'), true);
  assert.equal(VALID_EVENTS.has('e2ee:error'), true);
  assert.equal(VALID_EVENTS.has('message:edit'), true);
});
