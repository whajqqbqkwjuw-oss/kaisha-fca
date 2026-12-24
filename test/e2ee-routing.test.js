'use strict';

// Incoming E2EE routing, retry-receipt throttling, and client lifecycle
// (disconnect/reconnect) behaviour.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceStore } = require('../src/e2ee/store');
const e2eeClient = require('../src/e2ee/client');
const signal = require('../src/e2ee/signal');
const binary = require('../src/e2ee/binary');
const proto = require('../src/e2ee/proto');

async function flush(ticks = 3) {
  for (let index = 0; index < ticks; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeHarness() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-routing-'));
  const receiver = DeviceStore.fromFile(path.join(directory, 'receiver.json'));
  const sender = DeviceStore.fromFile(path.join(directory, 'sender.json'));

  const events = [];
  const frames = [];
  const client = new e2eeClient.E2EEClient(
    {
      userID: '200',
      globalOptions: { listenEvents: true },
      globalCallback: (error, event) => {
        if (error) events.push({ error });
        else events.push(event);
      },
    },
    {},
  );
  client.store = receiver;
  client.connected = true;
  client.socket = {
    sendFrame(frame) {
      frames.push(Buffer.from(frame));
    },
  };

  const preKey = receiver.generatePreKeys(1)[0];
  const bundle = {
    registrationId: receiver.registrationId,
    deviceId: 0,
    identityKey: receiver.identityPublic(),
    signedPreKey: {
      keyId: receiver.signedPreKey.id,
      publicKey: Buffer.concat([Buffer.from([5]), Buffer.from(receiver.signedPreKey.pub, 'base64')]),
      signature: Buffer.from(receiver.signedPreKey.signature, 'base64'),
    },
    preKey: {
      keyId: preKey.id,
      publicKey: Buffer.concat([Buffer.from([5]), preKey.pub]),
    },
  };
  signal.establishSession(sender, '200.0@msgr', bundle);

  return {
    directory,
    client,
    receiver,
    sender,
    bundle,
    preKey,
    events,
    frames,
    decodeFrames() {
      return frames.map((frame) => {
        try {
          return binary.unmarshal(frame);
        } catch (error) {
          return { tag: 'unparsable' };
        }
      });
    },
    cleanup() {
      client.disconnect();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

// Builds the same wire payload the Messenger consumer app uses for a text
// message: transport{1: application{1: messageApp}} with the consumer message
// nested as messageApp{1:{4:{2:{1:{1:{1:{1:text}}}}}}}.
function textPayload(text) {
  const messageText = new proto.ProtoWriter().string(1, text).build();
  const content = new proto.ProtoWriter().bytes(1, messageText).build();
  const consumerPayload = new proto.ProtoWriter().bytes(1, content).build();
  const consumerApp = new proto.ProtoWriter().bytes(1, consumerPayload).build();
  const application = e2eeClient.encodeMessageApplication(consumerApp);
  return e2eeClient.encodeMessageTransport({ messageApp: application.messageApp });
}

function messageNode(id, from, type, ciphertext) {
  return {
    tag: 'message',
    attrs: { id, from, type: 'text' },
    content: [{ tag: 'enc', attrs: { v: '3', type }, content: ciphertext }],
  };
}

test('an incoming prekey message is decrypted and emitted as an encrypted message event', () => {
  const harness = makeHarness();
  try {
    const { client, sender, events, receiver } = harness;
    const encrypted = signal.encrypt(sender, '200.0@msgr', textPayload('hello from the other side'));
    assert.equal(encrypted.type, 'pkmsg');

    client.handleEncryptedMessage(messageNode('msg-1', '100.0@msgr', 'pkmsg', encrypted.ciphertext));

    assert.equal(events.length, 1);
    const event = events[0];
    assert.equal(event.type, 'message');
    assert.equal(event.isE2EE, true);
    assert.equal(event.body, 'hello from the other side');
    assert.equal(event.threadID, '100');
    assert.equal(event.senderID, '100');
    assert.equal(event.messageID, 'msg-1');
    assert.equal(receiver.threads['100'], true);
    assert.equal(receiver.history['100'][0].body, 'hello from the other side');
    assert.equal(client.stats.decrypted, 1);
    assert.equal(client.stats.decryptFailures, 0);

    // The frame was acknowledged.
    const tags = harness.decodeFrames().map((node) => node.tag);
    assert.ok(tags.includes('ack'));
  } finally {
    harness.cleanup();
  }
});

test('an incoming group E2EE message preserves its group JID and isGroup flag', () => {
  const harness = makeHarness();
  try {
    const { client, sender, events } = harness;
    const encrypted = signal.encrypt(sender, '200.0@msgr', textPayload('hello group'));
    const node = messageNode('group-msg-1', '100-200@group.facebook.com', 'pkmsg', encrypted.ciphertext);
    node.attrs.participant = '100.0@msgr';

    client.handleEncryptedMessage(node);

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'message');
    assert.equal(events[0].body, 'hello group');
    assert.equal(events[0].threadID, '100-200');
    assert.equal(events[0].senderID, '100');
    assert.equal(events[0].isGroup, true);
    assert.equal(events[0].isE2EE, true);
  } finally {
    harness.cleanup();
  }
});

test('group E2EE reaction, edit, and unsend events are marked as group events', () => {
  const harness = makeHarness();
  try {
    const { client } = harness;
    const chatJid = '100-200@group.facebook.com';

    const reaction = client.buildE2EEEvent({
      kind: 'reaction',
      reaction: { targetMessageID: 'group-msg-1', text: 'like' },
    }, '100-200', '100', chatJid);
    const edit = client.buildE2EEEvent({
      kind: 'edit',
      edit: { targetMessageID: 'group-msg-1', text: 'updated' },
    }, '100-200', '100', chatJid);
    const unsend = client.buildE2EEEvent({
      kind: 'revoke',
      revoke: { targetMessageID: 'group-msg-1' },
    }, '100-200', '100', chatJid);

    assert.equal(reaction.isGroup, true);
    assert.equal(edit.isGroup, true);
    assert.equal(unsend.isGroup, true);
  } finally {
    harness.cleanup();
  }
});

test('a plaintext frame is never reported as a decrypted message', () => {
  const harness = makeHarness();
  try {
    const { client, events } = harness;
    client.handleFrame(
      binary.marshal({
        tag: 'message',
        attrs: { id: 'plain-1', from: '100.0@msgr', type: 'text' },
        content: [{ tag: 'body', attrs: {}, content: Buffer.from('plaintext body') }],
      }),
    );

    assert.deepEqual(events, []);
    assert.equal(client.stats.decrypted, 0);
    const tags = harness.decodeFrames().map((node) => node.tag);
    assert.ok(tags.includes('ack'), 'plaintext frames are still acknowledged');
  } finally {
    harness.cleanup();
  }
});

test('a frame that cannot be decrypted is acknowledged and requests a bounded number of retries', async () => {
  const harness = makeHarness();
  try {
    const { client, sender, events, frames } = harness;
    // Encrypt for a device the receiver has no session with: decryption fails.
    const encrypted = signal.encrypt(sender, '200.0@msgr', textPayload('for another device'));
    const node = messageNode('msg-retry', '999.0@msgr', 'msg', encrypted.ciphertext);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      client.handleEncryptedMessage(node);
    }
    await flush();

    assert.deepEqual(events, []);
    assert.equal(client.stats.decryptFailures, 5);
    const receipts = harness.decodeFrames().filter((decoded) => decoded.tag === 'receipt');
    assert.equal(receipts.length, 3, 'retry receipts are throttled per message id');
    assert.equal(client.stats.retryReceiptsSent, 3);
    assert.ok(receipts.every((receipt) => (receipt.attrs || {}).type === 'retry'));
    // Every attempt is still acknowledged so the server stops re-delivering.
    assert.equal(harness.decodeFrames().filter((decoded) => decoded.tag === 'ack').length, 5);
    assert.ok(frames.length > 0);
  } finally {
    harness.cleanup();
  }
});

test('a duplicate message does not trigger a retry receipt', () => {
  const harness = makeHarness();
  try {
    const { client, sender, events } = harness;
    const first = signal.encrypt(sender, '200.0@msgr', textPayload('first'));
    client.handleEncryptedMessage(messageNode('m-1', '100.0@msgr', 'pkmsg', first.ciphertext));
    const second = signal.encrypt(sender, '200.0@msgr', textPayload('second'));
    client.handleEncryptedMessage(messageNode('m-2', '100.0@msgr', 'msg', second.ciphertext));
    const before = harness.decodeFrames().filter((decoded) => decoded.tag === 'receipt').length;
    assert.equal(before, 0);

    // Re-delivery of the same message: duplicate detection, no retry request.
    client.handleEncryptedMessage(messageNode('m-2', '100.0@msgr', 'msg', second.ciphertext));
    const after = harness.decodeFrames().filter((decoded) => decoded.tag === 'receipt').length;
    assert.equal(after, 0);
    assert.equal(events.length, 2);
    assert.equal(client.stats.decryptFailures, 1);
  } finally {
    harness.cleanup();
  }
});

test('a message encrypted to a lost signed prekey is diagnosed and the sender is asked to re-publish', async () => {
  const harness = makeHarness();
  try {
    const { client, sender, receiver } = harness;
    // The sender's session was established with signed prekey 1.
    const lostId = receiver.signedPreKey.id;
    const encrypted = signal.encrypt(sender, '200.0@msgr', textPayload('undecryptable'));

    // Rotate to a new key, then lose the old private half: this is the exact
    // shape of the historical "No signed prekey 2" failure.
    receiver.rotateSignedPreKey();
    delete receiver.signedPreKeys[lostId];

    assert.throws(() => signal.decryptPreKey(receiver, '100.0@msgr', encrypted.ciphertext), (error) => {
      assert.equal(error.code, 'E2EE_MISSING_SIGNED_PREKEY');
      assert.equal(error.signedPreKeyId, lostId);
      assert.deepEqual(error.availableSignedPreKeyIds, [receiver.signedPreKey.id]);
      return true;
    });

    client.handleEncryptedMessage(messageNode('m-missing', '100.0@msgr', 'pkmsg', encrypted.ciphertext));
    await flush();

    const receipts = harness.decodeFrames().filter((decoded) => decoded.tag === 'receipt');
    assert.equal(receipts.length, 1, 'the sender is asked to re-publish its prekeys');
    const keysNode = receipts[0].content.find((child) => child && child.tag === 'keys');
    assert.ok(keysNode, 'the retry receipt carries the current usable keys');
    const skey = keysNode.content.find((child) => child && child.tag === 'skey');
    assert.ok(skey, 'the retry receipt advertises the current signed prekey');
    assert.equal(client.stats.decryptFailures, 1);
    // Nothing was invented locally: no session from an undecryptable message and
    // the one-time prekey is not burned.
    assert.equal(receiver.sessions['100.0'], undefined);
    assert.ok(receiver.preKeys[harness.preKey.id]);
  } finally {
    harness.cleanup();
  }
});

test('disconnect rejects pending IQs, clears timers, and ignores late frames', async () => {
  const harness = makeHarness();
  try {
    const { client } = harness;
    client.startHeartbeat();
    assert.ok(client.heartbeatTimer);
    assert.ok(client.prekeyTimer);

    const pending = client.requestIQ({ tag: 'iq', attrs: { id: 'pending-1', type: 'get', xmlns: 'encrypt' } });
    assert.equal(Object.keys(client.pendingIQs).length, 1);

    client.disconnect();

    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'E2EE_CLIENT_CLOSED');
      return true;
    });
    assert.equal(Object.keys(client.pendingIQs).length, 0);
    assert.equal(client.heartbeatTimer, null);
    assert.equal(client.prekeyTimer, null);
    assert.equal(client.socket, null);
    assert.equal(client.connected, false);
    assert.equal(client.getStatus().connected, false);

    // Frames arriving after shutdown must not throw or resurrect state.
    client.handleFrame(binary.marshal({ tag: 'success', attrs: { jid: '200.0@msgr' }, content: null }));
    await client.sendNode({ tag: 'presence', attrs: {}, content: null }).catch((error) => {
      assert.equal(error.code, 'E2EE_CLIENT_CLOSED');
    });
  } finally {
    harness.cleanup();
  }
});

test('a socket failure reports disconnection once and stops the read loop', async () => {
  const harness = makeHarness();
  try {
    const { client } = harness;
    let disconnectCalls = 0;
    client.onDisconnect = () => {
      disconnectCalls += 1;
    };
    client.socket = {
      sendFrame() {},
      readFrame: () => Promise.reject(new Error('E2EE socket closed')),
    };
    client.readLoop();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(disconnectCalls, 1);
    assert.equal(client.connected, false);
    assert.equal(client.socket, null);
    assert.equal(client.connectPromise, null);

    // After an explicit disconnect the callback is not invoked again.
    client.onDisconnect = () => {
      disconnectCalls += 1;
    };
    client.disconnect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(disconnectCalls, 1);
  } finally {
    harness.cleanup();
  }
});

test('a plaintext acknowledgement of an E2EE frame is never mistaken for decryption', () => {
  const harness = makeHarness();
  try {
    const { client, events } = harness;
    // An `enc` node with an unsupported type (group sender key distribution).
    client.handleEncryptedMessage({
      tag: 'message',
      attrs: { id: 'skdm-1', from: '100.0@msgr' },
      content: [{ tag: 'enc', attrs: { v: '3', type: 'skmsg' }, content: Buffer.alloc(32, 1) }],
    });
    assert.deepEqual(events, []);
    assert.equal(client.stats.decrypted, 0);
  } finally {
    harness.cleanup();
  }
});
