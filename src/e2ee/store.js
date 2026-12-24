"use strict";

var fs = require("fs");
var path = require("path");
var nodeCrypto = require("crypto");
var cryptoUtils = require("./crypto");

var FILE_MODE = 384; // 0o600
var STORE_VERSION = 2;

function b64(buf) {
  return Buffer.from(buf).toString("base64");
}

function unb64(value) {
  return Buffer.from(value, "base64");
}

function randomUUID() {
  var bytes = nodeCrypto.randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  var hex = bytes.toString("hex");
  return (
    hex.slice(0, 8) +
    "-" +
    hex.slice(8, 12) +
    "-" +
    hex.slice(12, 16) +
    "-" +
    hex.slice(16, 20) +
    "-" +
    hex.slice(20)
  );
}

function storeError(code, message, cause) {
  var err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function decodeKey(value, length, fieldName) {
  if (typeof value !== "string" || value === "") {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "E2EE device store is missing " + fieldName + "; refusing to regenerate an existing identity"
    );
  }
  var buf = unb64(value);
  if (buf.length !== length) {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "E2EE device store field " + fieldName + " is " + buf.length + " bytes, expected " + length
    );
  }
  return buf;
}

function DeviceStore(filePath) {
  this.path = filePath || "";
  this.noiseKeyPriv = null;
  this.identityKeyPair = null;
  this.signedPreKey = null;
  this.registrationId = 0;
  this.facebookUUID = "";
  this.jidUser = "";
  this.jidDevice = 0;
  this.nextPreKeyId = 1;
  this.preKeys = {};
  this.usedPreKeys = {};
  this.usedPreKeyOrder = [];
  this.signedPreKeys = {};
  // Server-acknowledged state. `null` means "this process never received an
  // acknowledgment for the current signed prekey"; it must never be treated as
  // proof of what the server registered (see E2EEClient#getStatus).
  this.uploadedSignedPreKeyId = null;
  this.uploadedSignedPreKeyAt = null;
  this.sessions = {};
  this.identities = {};
  this.threads = {};
  this.history = {};
  this.backup = null;
  this.lastSavedAt = null;
}

DeviceStore.MAX_HISTORY_PER_THREAD = 200;

DeviceStore.prototype.appendHistory = function(threadId, message) {
  var key = String(threadId);
  var list = this.history[key] || [];
  list.push(message);
  if (list.length > DeviceStore.MAX_HISTORY_PER_THREAD) {
    list = list.slice(list.length - DeviceStore.MAX_HISTORY_PER_THREAD);
  }
  this.history[key] = list;
};

DeviceStore.prototype.initialize = function() {
  this.noiseKeyPriv = nodeCrypto.randomBytes(32);
  this.identityKeyPair = cryptoUtils.generateKeyPair();
  this.signedPreKeys = {};
  this.signedPreKey = generateSignedPreKey(this.identityKeyPair.priv, 1);
  this.signedPreKeys[this.signedPreKey.id] = this.signedPreKey;
  this.registrationId = nodeCrypto.randomBytes(2).readUInt16BE(0) & 16383 || 1;
  this.facebookUUID = randomUUID();
  this.nextPreKeyId = 1;
  this.uploadedSignedPreKeyId = null;
  this.uploadedSignedPreKeyAt = null;
  this.save();
};

function generateSignedPreKey(identityPriv, id) {
  if (!Buffer.isBuffer(identityPriv) || identityPriv.length !== 32) {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "Cannot create a signed prekey without a persisted identity private key"
    );
  }
  var pair = cryptoUtils.generateKeyPair();
  var signature = cryptoUtils.xeddsaSign(identityPriv, Buffer.concat([Buffer.from([5]), pair.pub]));
  return {
    id: id,
    priv: b64(pair.priv),
    pub: b64(pair.pub),
    signature: b64(signature),
    createdAt: Date.now()
  };
}

DeviceStore.prototype.rotateSignedPreKey = function() {
  if (!this.identityKeyPair || !Buffer.isBuffer(this.identityKeyPair.priv)) {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "Cannot rotate the signed prekey without a loaded identity key pair"
    );
  }
  var known = Object.keys(this.signedPreKeys || {}).map(Number).filter(function(id) {
    return Number.isInteger(id) && id >= 0;
  });
  if (this.signedPreKey && Number.isInteger(Number(this.signedPreKey.id))) {
    known.push(Number(this.signedPreKey.id));
  }
  var nextId = known.length ? Math.max.apply(null, known) + 1 : 1;
  var record = generateSignedPreKey(this.identityKeyPair.priv, nextId);
  this.signedPreKey = record;
  // Older signed prekeys stay in `signedPreKeys`: messages encrypted before the
  // rotation still reference their IDs and must stay decryptable.
  this.signedPreKeys[nextId] = record;
  // Persist before the public key can be uploaded. Otherwise Messenger may start
  // encrypting to this key while a restart leaves only the previous private key.
  this.save();
  return record;
};

DeviceStore.prototype.getSignedPreKeyById = function(id) {
  if (id === null || id === undefined) return null;
  var keyId = Number(id);
  if (!Number.isInteger(keyId) || keyId < 0) return null;
  var record = this.signedPreKeys[keyId] || this.signedPreKeys[String(keyId)] || null;
  if (!record && this.signedPreKey && Number(this.signedPreKey.id) === keyId) {
    record = this.signedPreKey;
  }
  if (!record || typeof record.priv !== "string" || record.priv === "") return null;
  return record;
};

DeviceStore.prototype.getSignedPreKeyIds = function() {
  return Object.keys(this.signedPreKeys || {})
    .map(Number)
    .filter(function(id) { return Number.isInteger(id); })
    .sort(function(a, b) { return a - b; });
};

// The signed prekey is only re-published when it has been replaced locally or
// when it is old enough to rotate. Rotation is deliberately rare: every
// rotation changes the key peers fetch, and a rotation that is not persisted
// before its public half is uploaded is exactly what makes older messages
// undecryptable.
DeviceStore.prototype.signedPreKeyNeedsRotation = function(maxAgeMs) {
  if (!this.signedPreKey || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return false;
  var createdAt = Number(this.signedPreKey.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return false;
  return Date.now() - createdAt > maxAgeMs;
};

DeviceStore.prototype.signedPreKeyNeedsUpload = function() {
  if (!this.signedPreKey) return true;
  return this.uploadedSignedPreKeyId !== Number(this.signedPreKey.id);
};

// Records a server acknowledgment. Called only after the upload IQ came back as
// a successful result, never before the request is sent.
DeviceStore.prototype.markSignedPreKeyUploaded = function(id) {
  var record = this.getSignedPreKeyById(id);
  if (!record) {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "Cannot record a signed-prekey upload acknowledgment for unknown ID " + id
    );
  }
  this.uploadedSignedPreKeyId = Number(record.id);
  this.uploadedSignedPreKeyAt = Date.now();
  this.save();
  return record;
};

// Non-consuming one-time-prekey lookup. A one-time prekey is only moved to
// `usedPreKeys` after a message that actually authenticated with it, so forged
// or corrupted prekey messages cannot exhaust the pool.
DeviceStore.prototype.peekPreKey = function(id) {
  var keyId = Number(id);
  if (!Number.isInteger(keyId)) return null;
  if (this.preKeys[keyId] || this.preKeys[String(keyId)]) {
    return { key: this.preKeys[keyId] || this.preKeys[String(keyId)], used: false };
  }
  if (this.usedPreKeys[keyId] || this.usedPreKeys[String(keyId)]) {
    return { key: this.usedPreKeys[keyId] || this.usedPreKeys[String(keyId)], used: true };
  }
  return null;
};

DeviceStore.prototype.takePreKey = function(id) {
  var key = this.preKeys[id];
  if (!key) return null;
  delete this.preKeys[id];
  // Keep recently used one-time prekeys: a message revoke re-uses the
  // envelope of the message it revokes, including its one-time prekey.
  this.usedPreKeys[id] = key;
  this.usedPreKeyOrder.push(Number(id));
  while (this.usedPreKeyOrder.length > 100) {
    delete this.usedPreKeys[this.usedPreKeyOrder.shift()];
  }
  return key;
};

DeviceStore.prototype.getUsedPreKey = function(id) {
  return this.usedPreKeys[id] || null;
};

DeviceStore.prototype.generatePreKeys = function(count) {
  var result = [];
  for (var i = 0; i < count; i++) {
    var id = this.nextPreKeyId++;
    var pair = cryptoUtils.generateKeyPair();
    this.preKeys[id] = { priv: b64(pair.priv), pub: b64(pair.pub) };
    result.push({ id: id, pub: pair.pub, priv: pair.priv });
  }
  // Persist the private halves before the public halves are uploaded.
  this.save();
  return result;
};

DeviceStore.prototype.signedPreKeyPublic = function() {
  if (!this.signedPreKey) throw storeError("E2EE_DEVICE_STORE_INVALID", "Device store has no signed prekey");
  return Buffer.concat([Buffer.from([5]), unb64(this.signedPreKey.pub)]);
};

DeviceStore.prototype.identityPublic = function() {
  if (!this.identityKeyPair || !this.identityKeyPair.pub) {
    throw storeError("E2EE_DEVICE_STORE_INVALID", "Device store has no identity key pair");
  }
  return this.identityKeyPair.pub;
};

// Safe, key-free view of the signed-prekey lifecycle. Used for logging and for
// the readiness/status API; it never contains private or public key material.
DeviceStore.prototype.getSignedPreKeyState = function() {
  var current = this.signedPreKey || null;
  var createdAt = current ? Number(current.createdAt) : NaN;
  return {
    currentId: current ? Number(current.id) : null,
    createdAt: Number.isFinite(createdAt) ? createdAt : null,
    ageMs: Number.isFinite(createdAt) ? Date.now() - createdAt : null,
    availableIds: this.getSignedPreKeyIds(),
    serverAcknowledgedId: this.uploadedSignedPreKeyId === undefined ? null : this.uploadedSignedPreKeyId,
    serverAcknowledgedAt: this.uploadedSignedPreKeyAt || null,
    needsUpload: this.signedPreKeyNeedsUpload()
  };
};

DeviceStore.prototype.toJSON = function() {
  return {
    version: STORE_VERSION,
    noise_key_priv: b64(this.noiseKeyPriv),
    identity_key_priv: b64(this.identityKeyPair.priv),
    identity_key_pub: b64(this.identityKeyPair.pub),
    signed_pre_key: this.signedPreKey,
    signed_pre_keys: this.signedPreKeys,
    uploaded_signed_pre_key_id: this.uploadedSignedPreKeyId,
    uploaded_signed_pre_key_at: this.uploadedSignedPreKeyAt,
    registration_id: this.registrationId,
    facebook_uuid: this.facebookUUID,
    jid_user: this.jidUser,
    jid_device: this.jidDevice,
    next_pre_key_id: this.nextPreKeyId,
    pre_keys: this.preKeys,
    used_pre_keys: this.usedPreKeys,
    used_pre_key_order: this.usedPreKeyOrder,
    sessions: this.sessions,
    identities: this.identities,
    e2ee_threads: this.threads,
    e2ee_history: this.history,
    backup: this.backup
  };
};

var saveCounter = 0;

function writeFileAtomic(filePath, contents) {
  var directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  var tmpPath = filePath + ".tmp-" + process.pid + "-" + saveCounter++;
  try {
    fs.writeFileSync(tmpPath, contents, { mode: FILE_MODE });
    // rename() is atomic on POSIX filesystems: a crash mid-write can no longer
    // leave a truncated device store behind (which would lose the identity).
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (cleanupError) { /* best effort */ }
    throw err;
  }
  try {
    fs.chmodSync(filePath, FILE_MODE);
  } catch (chmodError) { /* best effort on filesystems without POSIX modes */ }
}

DeviceStore.prototype.save = function() {
  if (!this.path) return;
  if (!this.identityKeyPair) {
    throw storeError("E2EE_DEVICE_STORE_INVALID", "Refusing to save a device store without an identity key pair");
  }
  writeFileAtomic(this.path, JSON.stringify(this.toJSON(), null, 2));
  this.lastSavedAt = Date.now();
};

function normalizeSignedPreKey(record) {
  if (!record || typeof record !== "object") return null;
  var id = Number(record.id);
  if (!Number.isInteger(id) || id < 0) return null;
  if (typeof record.priv !== "string" || record.priv === "") return null;
  if (typeof record.pub !== "string" || record.pub === "") return null;
  var normalized = {
    id: id,
    priv: record.priv,
    pub: record.pub,
    signature: typeof record.signature === "string" ? record.signature : ""
  };
  var createdAt = Number(record.createdAt);
  // Backward compatibility: stores written before rotation timestamps existed
  // have no `createdAt`. Treating them as brand new avoids a needless rotation
  // on the first synchronisation after an upgrade.
  normalized.createdAt = Number.isFinite(createdAt) && createdAt > 0 ? createdAt : Date.now();
  return normalized;
}

DeviceStore.prototype.load = function(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw storeError("E2EE_DEVICE_STORE_INVALID", "E2EE device store file is not a JSON object");
  }
  var noiseKeyPriv = decodeKey(data.noise_key_priv, 32, "noise_key_priv");
  var identityPriv = decodeKey(data.identity_key_priv, 32, "identity_key_priv");
  var identityPub = decodeKey(data.identity_key_pub, 32, "identity_key_pub");
  var derivedPub = cryptoUtils.publicFromPrivate(identityPriv);
  if (Buffer.compare(derivedPub, identityPub) !== 0) {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "E2EE device store identity public key does not match its private key; restore the file from a backup instead of regenerating the identity"
    );
  }

  this.noiseKeyPriv = noiseKeyPriv;
  this.identityKeyPair = { priv: identityPriv, pub: identityPub };

  var signedPreKeys = {};
  var source = data.signed_pre_keys && typeof data.signed_pre_keys === "object" ? data.signed_pre_keys : {};
  Object.keys(source).forEach(function(id) {
    var normalized = normalizeSignedPreKey(source[id]);
    if (normalized) signedPreKeys[normalized.id] = normalized;
  });
  var legacyCurrent = normalizeSignedPreKey(data.signed_pre_key);
  if (legacyCurrent && !signedPreKeys[legacyCurrent.id]) {
    signedPreKeys[legacyCurrent.id] = legacyCurrent;
  }
  this.signedPreKeys = signedPreKeys;
  var current = legacyCurrent && signedPreKeys[legacyCurrent.id]
    ? signedPreKeys[legacyCurrent.id]
    : null;
  if (!current) {
    var ids = Object.keys(signedPreKeys).map(Number).sort(function(a, b) { return a - b; });
    current = ids.length ? signedPreKeys[ids[ids.length - 1]] : null;
  }
  this.signedPreKey = current;

  this.uploadedSignedPreKeyId = Number.isInteger(data.uploaded_signed_pre_key_id)
    ? data.uploaded_signed_pre_key_id
    : null;
  this.uploadedSignedPreKeyAt = Number.isFinite(Number(data.uploaded_signed_pre_key_at))
    ? Number(data.uploaded_signed_pre_key_at)
    : null;
  if (this.uploadedSignedPreKeyId !== null && !this.getSignedPreKeyById(this.uploadedSignedPreKeyId)) {
    // The marker cannot outlive the key it refers to.
    this.uploadedSignedPreKeyId = null;
    this.uploadedSignedPreKeyAt = null;
  }

  this.registrationId = Number(data.registration_id) || this.registrationId;
  this.facebookUUID = typeof data.facebook_uuid === "string" ? data.facebook_uuid : this.facebookUUID;
  this.jidUser = data.jid_user || "";
  this.jidDevice = Number(data.jid_device) || 0;
  this.preKeys = data.pre_keys && typeof data.pre_keys === "object" ? data.pre_keys : {};
  this.usedPreKeys = data.used_pre_keys && typeof data.used_pre_keys === "object" ? data.used_pre_keys : {};
  this.usedPreKeyOrder = Array.isArray(data.used_pre_key_order) ? data.used_pre_key_order.slice() : [];
  this.sessions = data.sessions && typeof data.sessions === "object" ? data.sessions : {};
  this.identities = data.identities && typeof data.identities === "object" ? data.identities : {};
  this.threads = data.e2ee_threads && typeof data.e2ee_threads === "object" ? data.e2ee_threads : {};
  this.history = data.e2ee_history && typeof data.e2ee_history === "object" ? data.e2ee_history : {};
  this.backup = data.backup || null;

  var maxPreKeyId = 0;
  Object.keys(this.preKeys).forEach(function(id) {
    var value = Number(id);
    if (Number.isInteger(value) && value > maxPreKeyId) maxPreKeyId = value;
  });
  var nextPreKeyId = Number(data.next_pre_key_id);
  this.nextPreKeyId = Number.isInteger(nextPreKeyId) && nextPreKeyId > maxPreKeyId
    ? nextPreKeyId
    : maxPreKeyId + 1;
};

// Loads an existing device store, or creates one only when no file exists.
// Any unreadable or inconsistent file raises an error instead of being
// replaced: regenerating the identity would silently break every peer's
// existing sessions with this device.
DeviceStore.fromFile = function(filePath) {
  var store = new DeviceStore(filePath);
  if (!filePath || !fs.existsSync(filePath)) {
    store.initialize();
    return store;
  }
  var raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw storeError(
      "E2EE_DEVICE_STORE_UNREADABLE",
      "Could not read the E2EE device store at " + filePath + ": " + err.message +
        ". Fix the file permissions instead of deleting the identity.",
      err
    );
  }
  var data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw storeError(
      "E2EE_DEVICE_STORE_INVALID",
      "E2EE device store at " + filePath + " is not valid JSON. Restore it from a backup; " +
        "deleting it destroys the device identity and every existing encrypted session.",
      err
    );
  }
  store.load(data);
  return store;
};

module.exports = {
  DeviceStore: DeviceStore,
  randomUUID: randomUUID
};
