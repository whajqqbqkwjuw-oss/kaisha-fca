'use strict';

// Live E2EE listener check.
//
// This example never prints cookies, AppState contents, private keys or
// device-store contents. It separates the four stages that people usually
// conflate:
//
//   1. AUTH    - the appstate session is accepted by Facebook.
//   2. MQTT    - the realtime Sync Queue connection is up.
//   3. E2EE    - the encrypted device socket is up and prekey synchronization
//                completed (or reported why it did not).
//   4. MESSAGE - an incoming frame was decrypted and decoded into an event.
//
// Only stage 4 proves that encrypted-message decryption works; stage 2 does not.
//
// Usage:
//   KAISHA_APPSTATE_FILE=./appstate.json node examples/e2ee-listener.js
//
// Send the text `kaisha-fca e2ee test` from another account in a one-to-one
// encrypted conversation to see a decrypted message and an encrypted reply.

const fs = require('node:fs');
const path = require('node:path');
const { login } = require('../src');

const REPLY_TEXT = 'Kaisha FCA E2EE reply successful.';
const TEST_TEXT = 'kaisha-fca e2ee test';
const DEVICE_FILE =
  process.env.KAISHA_E2EE_DEVICE_PATH ||
  path.join(process.cwd(), '.kaisha', 'e2ee_device.json');

function out(tag, message) {
  process.stdout.write(`[${tag}] ${message}\n`);
}

function fail(tag, error) {
  const message = error && error.message ? error.message : String(error);
  process.stderr.write(`[${tag}] ${message}\n`);
}

// Publication of the signed prekey and the one-time pool are different facts:
// peers can open a session from the signed prekey alone, so a low pool is a
// warning about future sessions, not a reason to call the device unready.
function describePreKeyPool(info) {
  const pool = (info && (info.prekeyPool || (info.prekeySync && info.prekeySync.pool))) || null;
  const healthy = info && info.prekeyPoolHealthy !== undefined ? info.prekeyPoolHealthy : pool && pool.healthy;
  if (healthy === null || healthy === undefined) {
    return `one-time pool: unverified${pool && pool.errorCode ? ` (${pool.errorCode})` : ''}`;
  }
  if (healthy) return `one-time pool: ${pool && pool.count != null ? pool.count : 'healthy'} available`;
  return `one-time pool: LOW (server reports ${pool && pool.count != null ? pool.count : 'fewer than the minimum'}); ` +
    'encryption works, refill is retried on the next server notification';
}

function describePreKeySync(info) {
  if (!info || info.prekeySynchronized === undefined) return 'state unknown';
  if (info.prekeySynchronized) {
    const sync = info.prekeySync || {};
    return `synchronized (action=${sync.action || 'none'}, signedPreKey=${sync.signedPreKeyId}, ` +
      `serverAcknowledged=${sync.serverAcknowledgedSignedPreKeyId}, ` +
      `serverCount=${sync.serverPreKeyCount == null ? 'unverified' : sync.serverPreKeyCount}, ` +
      `${describePreKeyPool(info)})`;
  }
  const error = (info.prekeySync && info.prekeySync.error) || {};
  return `NOT synchronized (code=${error.code || 'unknown'}) - encrypted messages may fail until it succeeds`;
}

async function main() {
  const appStatePath = path.resolve(process.env.KAISHA_APPSTATE_FILE || './appstate.json');

  if (!fs.existsSync(appStatePath)) {
    throw new Error(
      'AppState file not found. Set KAISHA_APPSTATE_FILE or place appstate.json in the project root.'
    );
  }

  let appstate;
  try {
    appstate = JSON.parse(fs.readFileSync(appStatePath, 'utf8'));
  } catch (error) {
    // Do not echo the file: it contains authentication cookies.
    throw new Error('AppState file is not valid JSON (' + error.message + ').');
  }
  if (!Array.isArray(appstate) || appstate.length === 0) {
    throw new TypeError('AppState file must contain a non-empty cookie array.');
  }

  out('AUTH', 'Signing in with the AppState session (cookies are never printed)...');
  const client = await login({ type: 'appstate', appstate });
  out('AUTH', `Authenticated as user ${client.session.data.userID}.`);

  // The device identity is only ever loaded, never recreated here: deleting it
  // would break every existing encrypted session.
  out('E2EE', `Device store: ${DEVICE_FILE} (${fs.existsSync(DEVICE_FILE) ? 'existing identity' : 'will be created once'})`);

  let ready = false;
  let e2eeReady = false;
  let decryptedMessages = 0;
  const failures = [];

  client.events.on('connected', () => {
    out('MQTT', 'Realtime connection established (Sync Queue not published yet).');
  });

  client.events.on('ready', () => {
    ready = true;
    out('READY', 'Sync Queue published. Waiting for the E2EE device connection...');
  });

  client.events.on('disconnected', (code) => {
    ready = false;
    fail('MQTT', `Realtime connection closed (code=${code}).`);
  });

  client.events.on('e2ee:connected', (info) => {
    e2eeReady = Boolean(info && info.prekeySynchronized);
    out('E2EE', `Device socket up (device=${info && info.deviceId}).`);
    out('E2EE', `Signed-prekey synchronization: ${describePreKeySync(info)}.`);
    if (!e2eeReady) {
      out('E2EE', 'Connected but not ready: prekey publication is incomplete.');
    } else if (info && info.prekeyPoolHealthy === false) {
      out('E2EE', 'Ready for encryption, but the one-time prekey pool is low (see above).');
    }
  });

  client.events.on('e2ee:error', (error) => {
    const code = error && error.code ? ` (${error.code})` : '';
    if (error && error.nonFatal) {
      fail('E2EE', `${error.message}${code}`);
      return;
    }
    e2eeReady = false;
    failures.push(error && error.message ? error.message : String(error));
    fail('E2EE', `${error && error.message ? error.message : String(error)}${code}`);
  });

  client.events.on('message', async (event) => {
    const encrypted = Boolean(event.isE2EE);
    if (encrypted) {
      decryptedMessages += 1;
      out(
        'DECRYPTED',
        `thread=${event.threadID} sender=${event.senderID} messageID=${event.messageID} ` +
          `body=${JSON.stringify(event.body || '')}`
      );
    } else {
      out(
        'MESSAGE',
        `thread=${event.threadID} sender=${event.senderID} messageID=${event.messageID} ` +
          `encrypted=no body=${JSON.stringify(event.body || '')}`
      );
    }

    if (encrypted && String(event.body || '').trim().toLowerCase() === TEST_TEXT) {
      try {
        const result = await client.api.sendE2EEMessage(event.threadID, REPLY_TEXT);
        out('E2EE', `Encrypted reply sent (messageID=${result && result.messageID}).`);
      } catch (error) {
        fail('E2EE', `Encrypted reply failed: ${error && error.message ? error.message : String(error)}`);
      }
    }
  });

  client.events.on('message:react', (event) => {
    out('REACTION', `message=${event.messageID} action=${event.action} reaction=${event.reaction}`);
  });

  client.events.on('message:edit', (event) => {
    out('EDIT', `message=${event.messageID} body=${JSON.stringify(event.body || '')}`);
  });

  client.events.on('message:unsend', (event) => {
    out('UNSEND', `message=${event.messageID}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    out('SHUTDOWN', `Received ${signal}; closing connections.`);
    try {
      client.disconnect();
    } catch (error) {
      fail('SHUTDOWN', error);
    }
    const status = typeof client.e2eeStatus === 'function' ? client.e2eeStatus() : null;
    out(
      'SUMMARY',
      `decrypted=${decryptedMessages} e2eeReady=${e2eeReady} syncQueueReady=${ready}` +
        (status && status.signedPreKey ? ` signedPreKey=${status.signedPreKey.currentId}` : '') +
        (failures.length ? ` e2eeErrors=${failures.length}` : '')
    );
    process.exit(0);
  };

  process.once('SIGINT', () => { shutdown('SIGINT'); });
  process.once('SIGTERM', () => { shutdown('SIGTERM'); });

  await client.listen();
  out('READY', 'Listener running. Encrypted messages are reported only after they decrypt.');

  const status = typeof client.e2eeStatus === 'function' ? client.e2eeStatus() : null;
  if (status) {
    out(
      'E2EE',
      `Status: socket=${status.connected ? 'up' : 'down'} ` +
        `device=${status.deviceRegistered ? status.deviceId : 'unregistered'} ` +
        `prekeySync=${status.prekeySynchronized ? 'ok' : 'pending'} ` +
        `prekeyPool=${status.prekeyPoolHealthy === false ? 'low' : status.prekeyPoolHealthy === true ? 'ok' : 'unverified'} ` +
        `signedPreKey=${status.signedPreKey ? status.signedPreKey.currentId : 'unknown'} ` +
        `serverAcknowledged=${status.serverAcknowledgedSignedPreKeyId == null ? 'unknown' : status.serverAcknowledgedSignedPreKeyId}`
    );
  }
}

main().catch((error) => {
  process.stderr.write(`[FAILED] ${error && error.message ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
