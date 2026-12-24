'use strict';

// Signal Protocol behaviour: session establishment, prekey/ratchet decryption,
// session persistence, and rejection of forged or malformed input.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceStore } = require('../src/e2ee/store');
const signal = require('../src/e2ee/signal');
const proto = require('../src/e2ee/proto');

const SENDER_JID = '100.0@msgr';
const RECEIVER_JID = '200.0@msgr';

function makePair() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-signal-'));
  const senderFile = path.join(directory, 'sender.json');
  const receiverFile = path.join(directory, 'receiver.json');
  const sender = DeviceStore.fromFile(senderFile);
  const receiver = DeviceStore.fromFile(receiverFile);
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
  return {
    directory,
    senderFile,
    receiverFile,
    sender,
    receiver,
    preKey,
    signed,
    bundle,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

function establishedPair() {
  const pair = makePair();
  signal.establishSession(pair.sender, RECEIVER_JID, pair.bundle);
  return pair;
}

// Rebuilds a serialized SignalMessage with a chosen counter, keeping the body
// shape otherwise intact (used to exercise the skipped-key limit).
function withCounter(ciphertext, counter) {
  const body = proto.decodeFields(ciphertext.subarray(1, ciphertext.length - 8));
  const rewritten = new proto.ProtoWriter()
    .bytes(1, body[1])
    .varint(2, counter)
    .varint(3, body[3] === undefined ? 0 : body[3])
    .bytes(4, body[4])
    .build();
  return Buffer.concat([Buffer.from([0x34]), rewritten, ciphertext.subarray(ciphertext.length - 8)]);
}

function preKeyMessageFields(ciphertext) {
  return proto.decodeFields(ciphertext.subarray(1));
}

function encodePreKeyMessage(fields) {
  const writer = new proto.ProtoWriter();
  if (fields[1] !== undefined) writer.varint(1, fields[1]);
  if (fields[2] !== undefined) writer.bytes(2, fields[2]);
  if (fields[3] !== undefined) writer.bytes(3, fields[3]);
  writer.bytes(4, fields[4]);
  if (fields[5] !== undefined) writer.varint(5, fields[5]);
  if (fields[6] !== undefined) writer.varint(6, fields[6]);
  return Buffer.concat([Buffer.from([0x34]), writer.build()]);
}

test('Signal decrypts the first prekey message and the following ratchet messages', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('first encrypted message'));
    assert.equal(first.type, 'pkmsg');
    assert.equal(signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext).toString(), 'first encrypted message');
    // The one-time prekey is consumed only by an authenticated message.
    assert.equal(pair.receiver.preKeys[pair.preKey.id], undefined);
    assert.ok(pair.receiver.usedPreKeys[pair.preKey.id]);

    const second = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('ratchet message'));
    assert.equal(second.type, 'msg');
    assert.equal(signal.decryptMessage(pair.receiver, SENDER_JID, second.ciphertext).toString(), 'ratchet message');

    const third = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('another ratchet message'));
    assert.equal(signal.decryptMessage(pair.receiver, SENDER_JID, third.ciphertext).toString(), 'another ratchet message');
  } finally {
    pair.cleanup();
  }
});

test('Signal sessions and ratchets survive a device-store reload', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('before reload'));
    assert.equal(signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext).toString(), 'before reload');

    const reloadedReceiver = DeviceStore.fromFile(pair.receiverFile);
    const reloadedSender = DeviceStore.fromFile(pair.senderFile);

    const second = signal.encrypt(reloadedSender, RECEIVER_JID, Buffer.from('after reload'));
    assert.equal(second.type, 'msg');
    assert.equal(signal.decryptMessage(reloadedReceiver, SENDER_JID, second.ciphertext).toString(), 'after reload');

    // The reply direction works from the persisted ratchet too.
    const reply = signal.encrypt(reloadedReceiver, SENDER_JID, Buffer.from('reply after reload'));
    assert.equal(reply.type, 'msg');
    assert.equal(signal.decryptMessage(reloadedSender, RECEIVER_JID, reply.ciphertext).toString(), 'reply after reload');
  } finally {
    pair.cleanup();
  }
});

test('Signal rejects a forged prekey message without consuming keys or installing a session', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('genuine'));
    const forged = Buffer.from(first.ciphertext);
    forged[forged.length - 20] ^= 0xff; // corrupt the ciphertext, MAC no longer matches

    assert.throws(() => signal.decryptPreKey(pair.receiver, SENDER_JID, forged), (error) => {
      assert.equal(error.code, 'E2EE_BAD_MAC');
      return true;
    });
    assert.ok(pair.receiver.preKeys[pair.preKey.id], 'one-time prekey must not be consumed');
    assert.equal(pair.receiver.sessions[SENDER_JID.replace('@msgr', '')], undefined);

    // The genuine message still decrypts and now consumes the key.
    assert.equal(signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext).toString(), 'genuine');
    assert.equal(pair.receiver.preKeys[pair.preKey.id], undefined);
  } finally {
    pair.cleanup();
  }
});

test('Signal keeps older signed prekeys decryptable after a rotation', () => {
  const pair = makePair();
  try {
    signal.establishSession(pair.sender, RECEIVER_JID, pair.bundle);
    const oldKeyId = pair.receiver.signedPreKey.id;
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('encrypted to the old signed prekey'));

    // Rotate locally (as an age-based rotation would) before the message arrives.
    const rotated = pair.receiver.rotateSignedPreKey();
    assert.equal(rotated.id, oldKeyId + 1);
    assert.ok(pair.receiver.getSignedPreKeyById(oldKeyId));

    assert.equal(
      signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext).toString(),
      'encrypted to the old signed prekey'
    );
  } finally {
    pair.cleanup();
  }
});

test('Signal reports a missing signed prekey with safe diagnostics instead of guessing', () => {
  const pair = makePair();
  try {
    signal.establishSession(pair.sender, RECEIVER_JID, pair.bundle);
    const missingId = pair.receiver.signedPreKey.id;
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('undecryptable'));

    // Simulate the historical data loss this project hit: the server handed out
    // a signed prekey whose private half no longer exists locally.
    delete pair.receiver.signedPreKeys[missingId];
    pair.receiver.signedPreKey = null;

    assert.throws(() => signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext), (error) => {
      assert.equal(error.code, 'E2EE_MISSING_SIGNED_PREKEY');
      assert.equal(error.signedPreKeyId, missingId);
      assert.deepEqual(error.availableSignedPreKeyIds, []);
      assert.match(error.message, new RegExp(`^No signed prekey ${missingId} for ${SENDER_JID.replace('.', '\\.')}`));
      assert.match(error.message, /local signed prekey IDs: none/);
      assert.match(error.message, /server-acknowledged: (unknown|\d+)/);
      return true;
    });
  } finally {
    pair.cleanup();
  }
});

test('Signal rejects a prekey message that omits the signed prekey id', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('no signed prekey id'));
    const fields = preKeyMessageFields(first.ciphertext);
    delete fields[6];
    assert.throws(
      () => signal.decryptPreKey(pair.receiver, SENDER_JID, encodePreKeyMessage(fields)),
      (error) => {
        assert.equal(error.code, 'E2EE_MISSING_SIGNED_PREKEY_ID');
        return true;
      }
    );
    assert.ok(pair.receiver.preKeys[pair.preKey.id]);
  } finally {
    pair.cleanup();
  }
});

test('Signal rejects malformed prekey and ratchet payloads without mutating the session', () => {
  const pair = establishedPair();
  try {
    assert.throws(() => signal.decryptPreKey(pair.receiver, SENDER_JID, Buffer.from([0x34])), (error) => {
      assert.equal(error.code, 'E2EE_MALFORMED_MESSAGE');
      return true;
    });
    assert.throws(() => signal.decryptPreKey(pair.receiver, SENDER_JID, Buffer.from([0x99, 0x01, 0x02])), (error) => {
      assert.equal(error.code, 'E2EE_MALFORMED_MESSAGE');
      return true;
    });

    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('establish'));
    signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext);
    const before = JSON.stringify(pair.receiver.sessions['100.0']);

    const second = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('truncated next'));
    const truncated = second.ciphertext.subarray(0, second.ciphertext.length - 20);
    assert.throws(() => signal.decryptMessage(pair.receiver, SENDER_JID, truncated), (error) => {
      assert.equal(error.code === 'E2EE_MALFORMED_MESSAGE' || error.code === 'E2EE_BAD_MAC', true);
      return true;
    });
    assert.equal(JSON.stringify(pair.receiver.sessions['100.0']), before, 'a rejected message must not advance the ratchet');

    // A prekey message with the base key stripped out is refused.
    const fields = preKeyMessageFields(first.ciphertext);
    delete fields[2];
    assert.throws(
      () => signal.decryptPreKey(pair.receiver, SENDER_JID, encodePreKeyMessage(fields)),
      (error) => {
        assert.equal(error.code, 'E2EE_MALFORMED_MESSAGE');
        return true;
      }
    );
  } finally {
    pair.cleanup();
  }
});

test('Signal refuses to derive unbounded skipped message keys', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('establish'));
    signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext);

    const second = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('huge counter'));
    const crafted = withCounter(second.ciphertext, 200000);

    const startedAt = Date.now();
    assert.throws(() => signal.decryptMessage(pair.receiver, SENDER_JID, crafted), (error) => {
      assert.equal(error.code, 'E2EE_TOO_MANY_SKIPPED');
      return true;
    });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1000, `crafted counter must be rejected quickly (took ${elapsed}ms)`);
    assert.equal(Object.keys(pair.receiver.sessions['100.0'].skippedKeys || {}).length, 0);

    // The genuine next message still decrypts.
    const third = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('still works'));
    assert.equal(signal.decryptMessage(pair.receiver, SENDER_JID, third.ciphertext).toString(), 'still works');
  } finally {
    pair.cleanup();
  }
});

test('Signal rejects a duplicate message without destroying the session', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('one'));
    signal.decryptPreKey(pair.receiver, SENDER_JID, first.ciphertext);
    const second = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('two'));
    assert.equal(signal.decryptMessage(pair.receiver, SENDER_JID, second.ciphertext).toString(), 'two');
    assert.throws(() => signal.decryptMessage(pair.receiver, SENDER_JID, second.ciphertext), (error) => {
      assert.equal(error.code, 'E2EE_DUPLICATE_MESSAGE');
      return true;
    });
    const third = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('three'));
    assert.equal(signal.decryptMessage(pair.receiver, SENDER_JID, third.ciphertext).toString(), 'three');
  } finally {
    pair.cleanup();
  }
});

test('Signal rejects an untrusted prekey bundle', () => {
  const pair = makePair();
  try {
    const tamperedSignature = { ...pair.bundle, signedPreKey: { ...pair.bundle.signedPreKey } };
    tamperedSignature.signedPreKey.signature = Buffer.alloc(64, 7);
    assert.throws(() => signal.establishSession(pair.sender, RECEIVER_JID, tamperedSignature), (error) => {
      assert.equal(error.code, 'E2EE_INVALID_BUNDLE_SIGNATURE');
      return true;
    });

    const noSignature = { ...pair.bundle, signedPreKey: { ...pair.bundle.signedPreKey } };
    delete noSignature.signedPreKey.signature;
    assert.throws(() => signal.establishSession(pair.sender, RECEIVER_JID, noSignature), (error) => {
      assert.equal(error.code, 'E2EE_INVALID_BUNDLE');
      return true;
    });

    const badIdentity = { ...pair.bundle, identityKey: Buffer.alloc(16) };
    assert.throws(() => signal.establishSession(pair.sender, RECEIVER_JID, badIdentity), (error) => {
      assert.equal(error.code, 'E2EE_INVALID_BUNDLE');
      return true;
    });

    assert.equal(signal.hasSession(pair.sender, RECEIVER_JID), false);
  } finally {
    pair.cleanup();
  }
});

test('Signal rejects an unknown sender session and reports it as such', () => {
  const pair = makePair();
  try {
    assert.throws(
      () => signal.decryptMessage(pair.receiver, '999.0@msgr', Buffer.alloc(48, 0x34)),
      (error) => {
        assert.equal(error.code, 'E2EE_NO_SESSION');
        return true;
      }
    );
  } finally {
    pair.cleanup();
  }
});

test('Signal exposes only IDs when describing a prekey message', () => {
  const pair = establishedPair();
  try {
    const first = signal.encrypt(pair.sender, RECEIVER_JID, Buffer.from('describe'));
    const description = signal.describePreKeyMessage(first.ciphertext);
    assert.equal(description.signedPreKeyId, pair.signed.id);
    assert.equal(description.preKeyId, pair.preKey.id);
    assert.equal(description.hasBaseKey, true);
    assert.equal(description.hasIdentityKey, true);
    assert.equal(description.hasMessage, true);
    const serialized = JSON.stringify(description);
    assert.equal(serialized.includes(pair.signed.priv), false);
    assert.equal(serialized.includes(pair.signed.pub), false);
    assert.equal(serialized.includes(pair.preKey.priv.toString('base64')), false);
    assert.deepEqual(signal.describePreKeyMessage(Buffer.from([0x34])), { error: 'E2EE_MALFORMED_MESSAGE' });
  } finally {
    pair.cleanup();
  }
});
