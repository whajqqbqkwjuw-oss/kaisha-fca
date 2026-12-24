"use strict";

var cryptoUtils = require("./crypto");
var proto = require("./proto");

var ZERO32 = Buffer.alloc(32);
var MESSAGE_VERSION = 3;
var SERIALIZED_PREFIX = 0x34;
var MAC_LENGTH = 8;
// Maximum number of message keys that can be skipped in one ratchet step.
// Without a bound, a single crafted message with a huge counter makes us derive
// (and store) an unbounded number of keys, which blocks the event loop.
var MAX_SKIP = 2000;
var MAX_SKIPPED_KEYS_STORED = 2000;

function b64ToBuf(value) {
  return Buffer.from(value, "base64");
}

function bufToB64(value) {
  return Buffer.from(value).toString("base64");
}

function signalError(code, message, extra) {
  var err = new Error(message);
  err.code = code;
  if (extra) {
    Object.keys(extra).forEach(function(key) {
      err[key] = extra[key];
    });
  }
  return err;
}

function toSafeInteger(value, name) {
  var number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 0 || number > Number.MAX_SAFE_INTEGER) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "Signal message has an invalid " + name);
  }
  return number;
}

function parseJid(jid) {
  var at = jid.indexOf("@");
  var userPart = at === -1 ? jid : jid.slice(0, at);
  var server = at === -1 ? "" : jid.slice(at + 1);
  var dot = userPart.indexOf(".");
  var colon = userPart.indexOf(":");
  var userEnd = dot !== -1 ? dot : colon !== -1 ? colon : userPart.length;
  var user = userPart.slice(0, userEnd) || userPart;
  var devicePart = colon !== -1 ? userPart.slice(colon + 1) : dot !== -1 ? userPart.slice(dot + 1) : "0";
  return { user: user, device: Number(devicePart) || 0, server: server };
}

function addressKey(jid) {
  var parsed = parseJid(jid);
  return parsed.user + "." + parsed.device;
}

function concatPublicKey(raw32) {
  return Buffer.concat([Buffer.from([5]), raw32]);
}

function deriveMasterSecret(identityPriv, basePriv, bundle) {
  var theirIdentity = bundle.identityKey;
  var theirSigned = bundle.signedPreKey.publicKey.subarray(1);
  var parts = [
    Buffer.alloc(32, 0xff),
    cryptoUtils.dh(identityPriv, theirSigned),
    cryptoUtils.dh(basePriv, theirIdentity),
    cryptoUtils.dh(basePriv, theirSigned)
  ];
  if (bundle.preKey && bundle.preKey.publicKey) {
    parts.push(cryptoUtils.dh(basePriv, bundle.preKey.publicKey.subarray(1)));
  }
  return Buffer.concat(parts);
}

function createChain(rootKey, theirRatchetKey, ourRatchetPriv) {
  var derived = cryptoUtils.hkdf(
    cryptoUtils.dh(ourRatchetPriv, theirRatchetKey),
    rootKey,
    Buffer.from("WhisperRatchet"),
    64
  );
  return { rootKey: derived.subarray(0, 32), chainKey: derived.subarray(32, 64) };
}

function deriveMessageKeys(messageKey) {
  var derived = cryptoUtils.hkdf(messageKey, ZERO32, Buffer.from("WhisperMessageKeys"), 80);
  return {
    cipherKey: derived.subarray(0, 32),
    macKey: derived.subarray(32, 64),
    iv: derived.subarray(64, 80)
  };
}

function advanceChainKey(chainKey) {
  return {
    messageKey: cryptoUtils.hmacSha256(chainKey, Buffer.from([1])),
    nextChainKey: cryptoUtils.hmacSha256(chainKey, Buffer.from([2]))
  };
}

function computeMac(macKey, senderIdentity, receiverIdentity, serializedBody) {
  return cryptoUtils
    .hmacSha256(macKey, Buffer.concat([senderIdentity, receiverIdentity, serializedBody]))
    .subarray(0, MAC_LENGTH);
}

function stripKeyPrefix(buf) {
  return buf.length === 33 ? Buffer.from(buf.subarray(1)) : Buffer.from(buf);
}

function decodeSignalMessage(ciphertext) {
  if (!Buffer.isBuffer(ciphertext) || ciphertext.length < 1 + MAC_LENGTH) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "Signal message is too short");
  }
  var prefix = ciphertext[0];
  if (prefix !== SERIALIZED_PREFIX && prefix !== 0x33) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "Unexpected Signal message version " + prefix);
  }
  var bodyWithMac = ciphertext.subarray(1);
  var body = bodyWithMac.subarray(0, bodyWithMac.length - MAC_LENGTH);
  var mac = bodyWithMac.subarray(bodyWithMac.length - MAC_LENGTH);
  var fields = decodeFieldsSafe(body, "SignalMessage");
  var ratchetKey = fields[1] ? stripKeyPrefix(fields[1]) : null;
  if (!ratchetKey || ratchetKey.length !== 32) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "Signal message has no valid ratchet key");
  }
  return {
    prefix: prefix,
    body: body,
    mac: mac,
    ratchetKey: ratchetKey,
    counter: toSafeInteger(fields[2] === undefined ? 0 : fields[2], "counter"),
    previousCounter: toSafeInteger(fields[3] === undefined ? 0 : fields[3], "previous counter"),
    ciphertext: fields[4] ? Buffer.from(fields[4]) : Buffer.alloc(0)
  };
}

function decodeFieldsSafe(bytes, label) {
  try {
    return proto.decodeFields(bytes);
  } catch (err) {
    throw signalError("E2EE_MALFORMED_MESSAGE", label + " could not be decoded: " + err.message, { cause: err });
  }
}

function decodePreKeySignalMessage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 2) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "PreKeySignalMessage is too short");
  }
  var prefix = bytes[0];
  if (prefix !== SERIALIZED_PREFIX && prefix !== 0x33) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "Unexpected PreKeySignalMessage version " + prefix);
  }
  var fields = decodeFieldsSafe(bytes.subarray(1), "PreKeySignalMessage");
  return {
    preKeyId: fields[1] !== undefined ? toSafeInteger(fields[1], "one-time prekey id") : null,
    baseKey: fields[2] ? stripKeyPrefix(fields[2]) : null,
    identityKey: fields[3] ? stripKeyPrefix(fields[3]) : null,
    message: fields[4] ? Buffer.from(fields[4]) : null,
    registrationId: fields[5] !== undefined ? toSafeInteger(fields[5], "registration id") : 0,
    // `null` (rather than 0) when field 6 is absent: the caller must not look up
    // a key id that the sender never specified.
    signedPreKeyId: fields[6] !== undefined ? toSafeInteger(fields[6], "signed prekey id") : null
  };
}

// Safe metadata for diagnostics. Never returns key material.
function describePreKeyMessage(bytes) {
  try {
    var parsed = decodePreKeySignalMessage(bytes);
    var inner = null;
    try {
      var message = decodeSignalMessage(parsed.message);
      inner = { counter: message.counter, previousCounter: message.previousCounter };
    } catch (innerError) {
      inner = { error: innerError.code || "E2EE_MALFORMED_MESSAGE" };
    }
    return {
      preKeyId: parsed.preKeyId,
      signedPreKeyId: parsed.signedPreKeyId,
      registrationId: parsed.registrationId,
      hasIdentityKey: !!(parsed.identityKey && parsed.identityKey.length === 32),
      hasBaseKey: !!(parsed.baseKey && parsed.baseKey.length === 32),
      hasMessage: !!parsed.message,
      message: inner
    };
  } catch (err) {
    return { error: err.code || "E2EE_MALFORMED_MESSAGE" };
  }
}

function deriveMessageKeysForKey(chainKey) {
  var advanced = advanceChainKey(chainKey);
  return {
    keys: deriveMessageKeys(advanced.messageKey),
    nextChainKey: advanced.nextChainKey
  };
}

function skipKeyId(ratchetKeyB64, counter) {
  return ratchetKeyB64 + ":" + counter;
}

function storeSkippedKeys(session, ratchetKeyB64, fromCounter, toCounter) {
  if (toCounter <= fromCounter || !session.receiverChainKey) return;
  var missing = toCounter - fromCounter;
  if (missing > MAX_SKIP) {
    throw signalError(
      "E2EE_TOO_MANY_SKIPPED",
      "Refusing to derive " + missing + " skipped message keys (limit " + MAX_SKIP + ")",
      { missing: missing }
    );
  }
  session.skippedKeys = session.skippedKeys || {};
  var chainKey = b64ToBuf(session.receiverChainKey);
  for (var index = fromCounter; index < toCounter; index++) {
    var step = deriveMessageKeysForKey(chainKey);
    var keys = step.keys;
    session.skippedKeys[skipKeyId(ratchetKeyB64, index)] = {
      cipherKey: bufToB64(keys.cipherKey),
      macKey: bufToB64(keys.macKey),
      iv: bufToB64(keys.iv)
    };
    chainKey = step.nextChainKey;
  }
  session.receiverChainKey = bufToB64(chainKey);
  session.receiverCounter = toCounter;
  var ids = Object.keys(session.skippedKeys);
  if (ids.length > MAX_SKIPPED_KEYS_STORED) {
    ids.slice(0, ids.length - MAX_SKIPPED_KEYS_STORED).forEach(function(id) {
      delete session.skippedKeys[id];
    });
  }
}

function sameBuffer(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return require("crypto").timingSafeEqual(a, b);
}

// Keeps the key used for the last few messages of a session, so a message
// that re-uses an envelope (a revoke re-sends the revoked message's envelope
// with a different plaintext) can still be decrypted. Same-counter messages
// with the same ciphertext are still treated as duplicates.
function rememberRecentMessageKey(session, counterKey, keys, body) {
  if (!session.recentMessageKeys) session.recentMessageKeys = {};
  if (!session.recentMessageKeyOrder) session.recentMessageKeyOrder = [];
  if (!session.recentMessageKeys[counterKey]) {
    session.recentMessageKeyOrder.push(counterKey);
  }
  session.recentMessageKeys[counterKey] = {
    cipherKey: bufToB64(keys.cipherKey),
    macKey: bufToB64(keys.macKey),
    iv: bufToB64(keys.iv),
    body: bufToB64(body || Buffer.alloc(0))
  };
  while (session.recentMessageKeyOrder.length > 50) {
    delete session.recentMessageKeys[session.recentMessageKeyOrder.shift()];
  }
}

function cloneSession(session) {
  // Sessions only contain JSON-safe values (base64 strings and numbers), so a
  // structural copy is enough to guarantee that a rejected message cannot leave
  // a half-advanced ratchet behind.
  return JSON.parse(JSON.stringify(session));
}

function decryptWithSession(store, jid, session, message, isPreKeyMessage, skipSave) {
  if (!message.ratchetKey) throw signalError("E2EE_MALFORMED_MESSAGE", "Signal message has no ratchet key");
  var ratchetKeyB64 = bufToB64(message.ratchetKey);
  if (session.remoteRatchetKey !== ratchetKeyB64) {
    if (session.receiverChainKey) {
      var previous = message.previousCounter || 0;
      storeSkippedKeys(session, session.remoteRatchetKey, session.receiverCounter, previous);
    }
    var receive = createChain(
      b64ToBuf(session.rootKey),
      message.ratchetKey,
      b64ToBuf(session.senderRatchetPriv)
    );
    session.rootKey = bufToB64(receive.rootKey);
    session.receiverChainKey = bufToB64(receive.chainKey);
    session.receiverCounter = 0;
    session.remoteRatchetKey = ratchetKeyB64;

    var ratchet = cryptoUtils.generateKeyPair();
    var send = createChain(receive.rootKey, message.ratchetKey, ratchet.priv);
    session.rootKey = bufToB64(send.rootKey);
    session.senderRatchetPriv = bufToB64(ratchet.priv);
    session.senderRatchetPub = bufToB64(ratchet.pub);
    session.senderChainKey = bufToB64(send.chainKey);
    session.previousCounter = session.senderCounter;
    session.senderCounter = 0;
    if (isPreKeyMessage) delete session.pendingPreKey;
  }

  var messageKeys;
  var counterKey = skipKeyId(ratchetKeyB64, message.counter);
  if (message.counter < session.receiverCounter) {
    var skipped = session.skippedKeys && session.skippedKeys[counterKey];
    var recent = session.recentMessageKeys && session.recentMessageKeys[counterKey];
    if (recent && recent.body === bufToB64(message.body || Buffer.alloc(0))) {
      throw signalError(
        "E2EE_DUPLICATE_MESSAGE",
        "Duplicate or too old message (counter " + message.counter + ")",
        { counter: message.counter }
      );
    }
    if (recent) {
      messageKeys = {
        cipherKey: b64ToBuf(recent.cipherKey),
        macKey: b64ToBuf(recent.macKey),
        iv: b64ToBuf(recent.iv)
      };
    } else if (skipped) {
      messageKeys = {
        cipherKey: b64ToBuf(skipped.cipherKey),
        macKey: b64ToBuf(skipped.macKey),
        iv: b64ToBuf(skipped.iv)
      };
      delete session.skippedKeys[counterKey];
      rememberRecentMessageKey(session, counterKey, messageKeys, message.body);
    } else {
      throw signalError(
        "E2EE_DUPLICATE_MESSAGE",
        "Duplicate or too old message (counter " + message.counter + ")",
        { counter: message.counter }
      );
    }
  } else {
    storeSkippedKeys(session, ratchetKeyB64, session.receiverCounter, message.counter);
    var step = deriveMessageKeysForKey(b64ToBuf(session.receiverChainKey));
    messageKeys = step.keys;
    session.receiverChainKey = bufToB64(step.nextChainKey);
    session.receiverCounter = message.counter + 1;
    rememberRecentMessageKey(session, counterKey, messageKeys, message.body);
  }

  var senderIdentity = concatPublicKey(b64ToBuf(session.remoteIdentity));
  var receiverIdentity = concatPublicKey(store.identityKeyPair.pub);
  var expectedMac = computeMac(
    messageKeys.macKey,
    senderIdentity,
    receiverIdentity,
    Buffer.concat([Buffer.from([message.prefix]), message.body])
  );
  if (!sameBuffer(expectedMac, message.mac)) {
    throw signalError("E2EE_BAD_MAC", "Bad MAC on E2EE message from " + jid);
  }

  var plaintext = cryptoUtils.aesCbcDecrypt(messageKeys.cipherKey, messageKeys.iv, message.ciphertext);
  if (!skipSave) {
    store.sessions[addressKey(jid)] = session;
    if (store.save) store.save();
  }
  return plaintext;
}

// Decrypts against a copy of the session and commits it only after the MAC
// verified, so a forged or corrupted message can never corrupt (or advance) a
// live ratchet.
function decryptAndCommit(store, jid, session, message) {
  var working = cloneSession(session);
  var plaintext = decryptWithSession(store, jid, working, message, false, true);
  store.sessions[addressKey(jid)] = working;
  if (store.save) store.save();
  return plaintext;
}

function missingSignedPreKeyError(store, signedPreKeyId, senderJid) {
  var available = [];
  try {
    available = store.getSignedPreKeyIds ? store.getSignedPreKeyIds() : [];
  } catch (err) {
    available = [];
  }
  var acknowledged = store.uploadedSignedPreKeyId;
  var err = signalError(
    "E2EE_MISSING_SIGNED_PREKEY",
    "No signed prekey " + signedPreKeyId + " for " + senderJid +
      " (local signed prekey IDs: " + (available.length ? available.join(",") : "none") +
      "; current: " + (store.signedPreKey ? store.signedPreKey.id : "none") +
      "; server-acknowledged: " + (acknowledged === null || acknowledged === undefined ? "unknown" : acknowledged) +
      "). The sender used a key this device no longer holds; it will be asked to re-publish.",
    { signedPreKeyId: signedPreKeyId, availableSignedPreKeyIds: available }
  );
  return err;
}

function decryptPreKey(store, senderJid, ciphertext) {
  var preKeyMessage = decodePreKeySignalMessage(ciphertext);
  if (!preKeyMessage.baseKey || preKeyMessage.baseKey.length !== 32) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "PreKeySignalMessage from " + senderJid + " has no valid base key");
  }
  if (!preKeyMessage.identityKey || preKeyMessage.identityKey.length !== 32) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "PreKeySignalMessage from " + senderJid + " has no valid identity key");
  }
  if (!preKeyMessage.message || preKeyMessage.message.length === 0) {
    throw signalError("E2EE_MALFORMED_MESSAGE", "PreKeySignalMessage from " + senderJid + " has no embedded message");
  }
  var baseKeyB64 = bufToB64(preKeyMessage.baseKey);
  var key = addressKey(senderJid);
  var existing = store.sessions[key];
  if (existing && existing.processedPreKeyBaseKey === baseKeyB64) {
    // The sender did not see our session yet (for example it retried the first
    // message), so decrypt with the established ratchet instead of starting a
    // second session from the same base key.
    return decryptAndCommit(store, senderJid, existing, decodeSignalMessage(preKeyMessage.message));
  }

  if (preKeyMessage.signedPreKeyId === null) {
    throw signalError(
      "E2EE_MISSING_SIGNED_PREKEY_ID",
      "PreKeySignalMessage from " + senderJid + " does not specify a signed prekey id"
    );
  }
  var signed = store.getSignedPreKeyById(preKeyMessage.signedPreKeyId);
  if (!signed) {
    throw missingSignedPreKeyError(store, preKeyMessage.signedPreKeyId, senderJid);
  }

  var oneTime = null;
  var replayedPreKey = false;
  if (preKeyMessage.preKeyId !== null) {
    var found = store.peekPreKey
      ? store.peekPreKey(preKeyMessage.preKeyId)
      : { key: store.preKeys[preKeyMessage.preKeyId] || store.getUsedPreKey(preKeyMessage.preKeyId), used: false };
    if (!found || !found.key) {
      throw signalError(
        "E2EE_MISSING_ONE_TIME_PREKEY",
        "No one-time prekey " + preKeyMessage.preKeyId + " for " + senderJid,
        { preKeyId: preKeyMessage.preKeyId }
      );
    }
    oneTime = found.key;
    // A revoke re-sends the revoked message's envelope, including its
    // one-time prekey; decrypt with it without replacing the live session.
    replayedPreKey = found.used === true;
  }

  var ourSignedPriv = b64ToBuf(signed.priv);
  var parts = [
    Buffer.alloc(32, 0xff),
    cryptoUtils.dh(ourSignedPriv, preKeyMessage.identityKey),
    cryptoUtils.dh(store.identityKeyPair.priv, preKeyMessage.baseKey),
    cryptoUtils.dh(ourSignedPriv, preKeyMessage.baseKey)
  ];
  if (oneTime) {
    parts.push(cryptoUtils.dh(b64ToBuf(oneTime.priv), preKeyMessage.baseKey));
  }
  var derived = cryptoUtils.hkdf(Buffer.concat(parts), ZERO32, Buffer.from("WhisperText"), 64);

  var session = {
    rootKey: bufToB64(derived.subarray(0, 32)),
    senderRatchetPriv: signed.priv,
    senderRatchetPub: signed.pub,
    senderChainKey: bufToB64(derived.subarray(32, 64)),
    senderCounter: 0,
    previousCounter: 0,
    remoteRatchetKey: null,
    receiverChainKey: null,
    receiverCounter: 0,
    remoteIdentity: bufToB64(preKeyMessage.identityKey),
    remoteRegistrationId: preKeyMessage.registrationId,
    skippedKeys: {},
    processedPreKeyBaseKey: baseKeyB64
  };

  var message = decodeSignalMessage(preKeyMessage.message);
  if (replayedPreKey) {
    // Decrypt-only replay: never replace the live session or consume keys.
    return decryptWithSession(store, senderJid, session, message, true, true);
  }

  // Everything below happens only after the message authenticated, so a forged
  // prekey message cannot burn a one-time prekey or install a broken session.
  var plaintext = decryptWithSession(store, senderJid, session, message, true, true);
  if (oneTime && store.takePreKey) store.takePreKey(preKeyMessage.preKeyId);
  store.sessions[key] = session;
  store.identities[preKeyMessage.identityKey.toString("base64")] = 1;
  if (store.save) store.save();
  return plaintext;
}

function decryptMessage(store, senderJid, ciphertext) {
  var session = store.sessions[addressKey(senderJid)];
  if (!session) {
    throw signalError(
      "E2EE_NO_SESSION",
      "No session for " + senderJid,
      { senderJid: senderJid }
    );
  }
  return decryptAndCommit(store, senderJid, session, decodeSignalMessage(ciphertext));
}

// `pendingPreKey` values are stored as base64 strings so a session that is
// persisted before its first send still serialises correctly. Older stores may
// hold Buffers (which JSON turns into `{type:"Buffer",data:[...]}`).
function pendingKeyBytes(value, label) {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value === "string") return Buffer.from(value, "base64");
  if (value && value.type === "Buffer" && Array.isArray(value.data)) return Buffer.from(value.data);
  throw signalError("E2EE_INVALID_SESSION", "Stored session has an invalid " + label);
}

function encodePreKeySignalMessage(session, signalMessage) {
  var pending = session.pendingPreKey;
  var writer = new proto.ProtoWriter();
  if (pending.preKeyId !== undefined && pending.preKeyId !== null) {
    writer.varint(1, pending.preKeyId);
  }
  writer
    .bytes(2, pendingKeyBytes(pending.baseKey, "pending base key"))
    .bytes(3, pendingKeyBytes(pending.identityKey, "pending identity key"))
    .bytes(4, signalMessage)
    .varint(5, pending.registrationId)
    .varint(6, pending.signedPreKeyId);
  return Buffer.concat([Buffer.from([SERIALIZED_PREFIX]), writer.build()]);
}

function hasSession(store, jid) {
  return !!store.sessions[addressKey(jid)];
}

function saveSession(store, jid, session) {
  store.sessions[addressKey(jid)] = session;
  if (store.save) store.save();
}

function normalizeBundlePublicKey(value) {
  if (!Buffer.isBuffer(value)) return null;
  if (value.length === 33) return value[0] === 5 ? value : null;
  if (value.length === 32) return concatPublicKey(value);
  return null;
}

function verifyBundleSignature(bundle) {
  if (!bundle || !bundle.signedPreKey || !bundle.signedPreKey.signature) return false;
  var publicKey = normalizeBundlePublicKey(bundle.signedPreKey.publicKey);
  if (!publicKey) return false;
  return cryptoUtils.xeddsaVerify(bundle.identityKey, publicKey, bufferFromSignature(bundle.signedPreKey.signature));
}

function bufferFromSignature(signature) {
  if (Buffer.isBuffer(signature)) return signature;
  if (typeof signature === "string") return Buffer.from(signature, "base64");
  if (signature && signature.type === "Buffer" && Array.isArray(signature.data)) return Buffer.from(signature.data);
  return Buffer.alloc(0);
}

function establishSession(store, jid, bundle) {
  if (!bundle || !Buffer.isBuffer(bundle.identityKey) || bundle.identityKey.length !== 32) {
    throw signalError("E2EE_INVALID_BUNDLE", "Prekey bundle for " + jid + " has no valid identity key");
  }
  var signedPreKeyPublic = normalizeBundlePublicKey(bundle.signedPreKey && bundle.signedPreKey.publicKey);
  if (!signedPreKeyPublic) {
    throw signalError("E2EE_INVALID_BUNDLE", "Prekey bundle for " + jid + " has no valid signed prekey");
  }
  if (!bundle.signedPreKey.signature) {
    throw signalError("E2EE_INVALID_BUNDLE", "Prekey bundle for " + jid + " has no signed prekey signature");
  }
  if (!verifyBundleSignature(bundle)) {
    throw signalError("E2EE_INVALID_BUNDLE_SIGNATURE", "Invalid signed prekey signature for " + jid);
  }
  var preKeyPublic = null;
  if (bundle.preKey && bundle.preKey.publicKey) {
    preKeyPublic = normalizeBundlePublicKey(bundle.preKey.publicKey);
    if (!preKeyPublic) {
      throw signalError("E2EE_INVALID_BUNDLE", "Prekey bundle for " + jid + " has an invalid one-time prekey");
    }
  }
  var normalizedBundle = {
    registrationId: bundle.registrationId,
    deviceId: bundle.deviceId,
    identityKey: bundle.identityKey,
    signedPreKey: {
      keyId: bundle.signedPreKey.keyId,
      publicKey: signedPreKeyPublic,
      signature: bufferFromSignature(bundle.signedPreKey.signature)
    },
    preKey: preKeyPublic ? { keyId: bundle.preKey.keyId, publicKey: preKeyPublic } : null
  };
  var identity = store.identityKeyPair;
  var base = cryptoUtils.generateKeyPair();
  var ratchet = cryptoUtils.generateKeyPair();
  var master = deriveMasterSecret(identity.priv, base.priv, normalizedBundle);
  var derived = cryptoUtils.hkdf(master, ZERO32, Buffer.from("WhisperText"), 64);
  var chain = createChain(derived.subarray(0, 32), normalizedBundle.signedPreKey.publicKey.subarray(1), ratchet.priv);
  var session = {
    rootKey: bufToB64(chain.rootKey),
    senderRatchetPriv: bufToB64(ratchet.priv),
    senderRatchetPub: bufToB64(ratchet.pub),
    senderChainKey: bufToB64(chain.chainKey),
    senderCounter: 0,
    previousCounter: 0,
    remoteRatchetKey: bufToB64(normalizedBundle.signedPreKey.publicKey.subarray(1)),
    remoteIdentity: bufToB64(normalizedBundle.identityKey),
    remoteRegistrationId: normalizedBundle.registrationId,
    pendingPreKey: {
      preKeyId: normalizedBundle.preKey ? normalizedBundle.preKey.keyId : null,
      signedPreKeyId: normalizedBundle.signedPreKey.keyId,
      baseKey: bufToB64(concatPublicKey(base.pub)),
      identityKey: bufToB64(concatPublicKey(identity.pub)),
      registrationId: store.registrationId
    }
  };
  if (store.identities[normalizedBundle.identityKey.toString("base64")] === undefined) {
    store.identities[normalizedBundle.identityKey.toString("base64")] = 1;
  }
  saveSession(store, jid, session);
  return session;
}

function encrypt(store, jid, plaintext) {
  var session = store.sessions[addressKey(jid)];
  if (!session) throw signalError("E2EE_NO_SESSION", "No session with " + jid);
  var chain = advanceChainKey(b64ToBuf(session.senderChainKey));
  var keys = deriveMessageKeys(chain.messageKey);
  var ciphertext = cryptoUtils.aesCbcEncrypt(keys.cipherKey, keys.iv, plaintext);
  var ratchetPub = b64ToBuf(session.senderRatchetPub);
  var body = new proto.ProtoWriter()
    .bytes(1, concatPublicKey(ratchetPub))
    .varint(2, session.senderCounter)
    .varint(3, session.previousCounter)
    .bytes(4, ciphertext)
    .build();
  var identity = store.identityKeyPair;
  var remoteIdentity = b64ToBuf(session.remoteIdentity);
  var mac = computeMac(
    keys.macKey,
    concatPublicKey(identity.pub),
    concatPublicKey(remoteIdentity),
    Buffer.concat([Buffer.from([SERIALIZED_PREFIX]), body])
  );
  var signalMessage = Buffer.concat([Buffer.from([SERIALIZED_PREFIX]), body, mac]);

  session.senderChainKey = bufToB64(chain.nextChainKey);
  session.senderCounter += 1;

  var result;
  if (session.pendingPreKey) {
    result = { type: "pkmsg", ciphertext: encodePreKeySignalMessage(session, signalMessage) };
    delete session.pendingPreKey;
  } else {
    result = { type: "msg", ciphertext: signalMessage };
  }
  saveSession(store, jid, session);
  return result;
}

module.exports = {
  parseJid: parseJid,
  addressKey: addressKey,
  hasSession: hasSession,
  establishSession: establishSession,
  encrypt: encrypt,
  decryptMessage: decryptMessage,
  decryptPreKey: decryptPreKey,
  decodePreKeySignalMessage: decodePreKeySignalMessage,
  describePreKeyMessage: describePreKeyMessage,
  MAX_SKIP: MAX_SKIP,
  MESSAGE_VERSION: MESSAGE_VERSION
};
