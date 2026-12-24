'use strict';

// DeviceStore lifecycle: creation, backward-compatible loading, signed-prekey
// rotation/persistence, and the guarantees that protect an existing identity.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DeviceStore } = require('../src/e2ee/store');
const cryptoUtils = require('../src/e2ee/crypto');
const signal = require('../src/e2ee/signal');

function tempStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-store-'));
  const file = path.join(directory, 'e2ee_device.json');
  return {
    directory,
    file,
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('DeviceStore creates an identity, a signed prekey, and an owner-only file', () => {
  const store = tempStore();
  try {
    const first = DeviceStore.fromFile(store.file);
    assert.equal(first.signedPreKey.id, 1);
    assert.deepEqual(first.getSignedPreKeyIds(), [1]);
    assert.equal(first.uploadedSignedPreKeyId, null);
    assert.equal(first.getSignedPreKeyById(1).priv, first.signedPreKey.priv);
    assert.equal(fs.statSync(store.file).mode & 0o777, 0o600);

    // The XEdDSA signature over the padded public key must verify.
    assert.equal(
      cryptoUtils.xeddsaVerify(
        first.identityPublic(),
        Buffer.concat([Buffer.from([5]), Buffer.from(first.signedPreKey.pub, 'base64')]),
        Buffer.from(first.signedPreKey.signature, 'base64')
      ),
      true
    );

    const second = DeviceStore.fromFile(store.file);
    assert.equal(second.identityPublic().toString('base64'), first.identityPublic().toString('base64'));
    assert.equal(second.noiseKeyPriv.toString('base64'), first.noiseKeyPriv.toString('base64'));
    assert.equal(second.signedPreKey.priv, first.signedPreKey.priv);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore writes atomically and leaves no temporary files behind', () => {
  const store = tempStore();
  try {
    const instance = DeviceStore.fromFile(store.file);
    for (let index = 0; index < 5; index += 1) instance.generatePreKeys(2);
    const files = fs.readdirSync(store.directory);
    assert.deepEqual(files, ['e2ee_device.json']);
    assert.doesNotThrow(() => readJson(store.file));
    assert.equal(instance.nextPreKeyId, 11);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore refuses to regenerate an identity from an unreadable store', () => {
  const store = tempStore();
  try {
    const original = DeviceStore.fromFile(store.file);
    const identity = original.identityPublic().toString('base64');

    fs.writeFileSync(store.file, '{"version":1,"noise_key_priv":');
    const brokenContents = fs.readFileSync(store.file, 'utf8');

    assert.throws(() => DeviceStore.fromFile(store.file), (error) => {
      assert.equal(error.code, 'E2EE_DEVICE_STORE_INVALID');
      assert.match(error.message, /not valid JSON/);
      assert.match(error.message, /destroys the device identity/);
      return true;
    });
    // The file must be left exactly as found: no silent regeneration.
    assert.equal(fs.readFileSync(store.file, 'utf8'), brokenContents);
    assert.notEqual(identity, undefined);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore refuses a store whose identity fields are missing or inconsistent', () => {
  const store = tempStore();
  try {
    const instance = DeviceStore.fromFile(store.file);
    const data = readJson(store.file);

    const { identity_key_priv, identity_key_pub, ...withoutIdentity } = data;
    fs.writeFileSync(store.file, JSON.stringify(withoutIdentity));
    assert.throws(() => DeviceStore.fromFile(store.file), (error) => {
      assert.equal(error.code, 'E2EE_DEVICE_STORE_INVALID');
      assert.match(error.message, /refusing to regenerate an existing identity/i);
      return true;
    });

    const other = tempStore();
    try {
      const otherStore = DeviceStore.fromFile(other.file);
      const mismatched = { ...data, identity_key_pub: otherStore.identityKeyPair.pub.toString('base64') };
      fs.writeFileSync(store.file, JSON.stringify(mismatched));
      assert.throws(() => DeviceStore.fromFile(store.file), (error) => {
        assert.equal(error.code, 'E2EE_DEVICE_STORE_INVALID');
        assert.match(error.message, /does not match its private key/);
        return true;
      });
      // The identity still belongs to the original device.
      assert.equal(instance.signedPreKey.id, 1);
      assert.ok(identity_key_priv && identity_key_pub);
    } finally {
      other.cleanup();
    }
  } finally {
    store.cleanup();
  }
});

test('DeviceStore loads a legacy store without the signed-prekey map', () => {
  const store = tempStore();
  try {
    const first = DeviceStore.fromFile(store.file);
    const current = first.signedPreKey;
    const data = readJson(store.file);
    delete data.signed_pre_keys;
    delete data.uploaded_signed_pre_key_id;
    delete data.uploaded_signed_pre_key_at;
    data.version = 1;
    fs.writeFileSync(store.file, JSON.stringify(data));

    const legacy = DeviceStore.fromFile(store.file);
    assert.equal(legacy.signedPreKey.id, current.id);
    assert.equal(legacy.getSignedPreKeyById(current.id).priv, current.priv);
    assert.deepEqual(legacy.getSignedPreKeyIds(), [current.id]);
    // An upgraded store has no acknowledgment yet, but must not claim one.
    assert.equal(legacy.uploadedSignedPreKeyId, null);
    assert.equal(legacy.signedPreKeyNeedsUpload(), true);
    // A legacy key without a timestamp is treated as fresh: no surprise rotation.
    assert.equal(typeof legacy.signedPreKey.createdAt, 'number');
    assert.equal(legacy.signedPreKeyNeedsRotation(7 * 24 * 60 * 60 * 1000), false);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore rotates signed prekeys, keeps older IDs, and persists before upload', () => {
  const store = tempStore();
  try {
    const instance = DeviceStore.fromFile(store.file);
    const original = instance.signedPreKey;

    const rotated = instance.rotateSignedPreKey();
    assert.equal(rotated.id, original.id + 1);
    assert.equal(instance.signedPreKey.id, rotated.id);
    assert.equal(instance.getSignedPreKeyById(original.id).priv, original.priv);
    assert.equal(instance.getSignedPreKeyById(rotated.id).priv, rotated.priv);
    assert.equal(instance.uploadedSignedPreKeyId, null);
    assert.equal(instance.signedPreKeyNeedsUpload(), true);

    // Persisted immediately, not on the next save().
    const onDisk = DeviceStore.fromFile(store.file);
    assert.equal(onDisk.signedPreKey.id, rotated.id);
    assert.equal(onDisk.getSignedPreKeyById(original.id).priv, original.priv);
    assert.deepEqual(onDisk.getSignedPreKeyIds(), [original.id, rotated.id]);

    const again = onDisk.rotateSignedPreKey();
    assert.equal(again.id, rotated.id + 1);
    assert.deepEqual(onDisk.getSignedPreKeyIds(), [original.id, rotated.id, again.id]);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore records acknowledgments only for keys it holds and persists them', () => {
  const store = tempStore();
  try {
    const instance = DeviceStore.fromFile(store.file);
    const id = instance.signedPreKey.id;
    instance.markSignedPreKeyUploaded(id);

    assert.equal(instance.uploadedSignedPreKeyId, id);
    assert.equal(typeof instance.uploadedSignedPreKeyAt, 'number');
    assert.equal(instance.signedPreKeyNeedsUpload(), false);

    const reloaded = DeviceStore.fromFile(store.file);
    assert.equal(reloaded.uploadedSignedPreKeyId, id);
    assert.equal(reloaded.signedPreKeyNeedsUpload(), false);

    // Rotating after an acknowledgment makes the new key outstanding again.
    const rotated = reloaded.rotateSignedPreKey();
    assert.equal(reloaded.signedPreKeyNeedsUpload(), true);

    assert.throws(() => reloaded.markSignedPreKeyUploaded(9999), (error) => {
      assert.equal(error.code, 'E2EE_DEVICE_STORE_INVALID');
      return true;
    });
    assert.equal(reloaded.uploadedSignedPreKeyId, id);
    assert.equal(reloaded.signedPreKey.id, rotated.id);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore drops an acknowledgment marker whose key no longer exists', () => {
  const store = tempStore();
  try {
    const instance = DeviceStore.fromFile(store.file);
    instance.markSignedPreKeyUploaded(instance.signedPreKey.id);
    const data = readJson(store.file);
    data.signed_pre_keys = {};
    data.signed_pre_key = { ...data.signed_pre_key, priv: '' };
    fs.writeFileSync(store.file, JSON.stringify(data));

    const reloaded = DeviceStore.fromFile(store.file);
    assert.equal(reloaded.uploadedSignedPreKeyId, null);
    assert.equal(reloaded.signedPreKeyNeedsUpload(), true);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore reports signed-prekey state without exposing key material', () => {
  const store = tempStore();
  try {
    const instance = DeviceStore.fromFile(store.file);
    instance.markSignedPreKeyUploaded(instance.signedPreKey.id);
    const state = instance.getSignedPreKeyState();
    assert.deepEqual(state.availableIds, [instance.signedPreKey.id]);
    assert.equal(state.currentId, instance.signedPreKey.id);
    assert.equal(state.serverAcknowledgedId, instance.signedPreKey.id);
    assert.equal(state.needsUpload, false);
    const serialized = JSON.stringify(state);
    assert.equal(serialized.includes(instance.signedPreKey.priv), false);
    assert.equal(serialized.includes(instance.signedPreKey.pub), false);
  } finally {
    store.cleanup();
  }
});

test('DeviceStore serializes a pending prekey session so it survives a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-store-pending-'));
  try {
    const senderFile = path.join(dir, 'sender.json');
    const receiverFile = path.join(dir, 'receiver.json');
    const sender = DeviceStore.fromFile(senderFile);
    const receiver = DeviceStore.fromFile(receiverFile);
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
    assert.equal(typeof sender.sessions['200.0'].pendingPreKey.baseKey, 'string');

    // Backward compatibility: an older build stored the pending keys as Buffers,
    // which JSON turns into {type:'Buffer',data:[...]}.
    const data = readJson(senderFile);
    const pending = data.sessions['200.0'].pendingPreKey;
    pending.baseKey = { type: 'Buffer', data: Array.from(Buffer.from(pending.baseKey, 'base64')) };
    pending.identityKey = { type: 'Buffer', data: Array.from(Buffer.from(pending.identityKey, 'base64')) };
    fs.writeFileSync(senderFile, JSON.stringify(data));

    const reloadedSender = DeviceStore.fromFile(senderFile);
    const first = signal.encrypt(reloadedSender, '200.0@msgr', Buffer.from('after reload'));
    assert.equal(first.type, 'pkmsg');
    assert.equal(
      signal.decryptPreKey(receiver, '100.0@msgr', first.ciphertext).toString(),
      'after reload'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
