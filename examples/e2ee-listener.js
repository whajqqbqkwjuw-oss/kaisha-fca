'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { login } = require('../src');

async function main() {
  const appStatePath = path.resolve(
    process.env.KAISHA_APPSTATE_FILE || './appstate.json'
  );

  if (!fs.existsSync(appStatePath)) {
    throw new Error(
      'AppState file not found. Set KAISHA_APPSTATE_FILE or place appstate.json in the project root.'
    );
  }

  const appstate = JSON.parse(fs.readFileSync(appStatePath, 'utf8'));
  if (!Array.isArray(appstate) || appstate.length === 0) {
    throw new TypeError('AppState file must contain a non-empty cookie array.');
  }

  const client = await login({ type: 'appstate', appstate });

  client.events.on('connected', () => {
    process.stdout.write('[MQTT] Connected.\n');
  });

  client.events.on('disconnected', (code) => {
    process.stdout.write(`[MQTT] Disconnected (code=${code}).\n`);
  });

  client.events.on('message', async (event) => {
    process.stdout.write(
      `[MESSAGE] thread=${event.threadID} sender=${event.senderID} e2ee=${Boolean(event.isE2EE)} body=${event.body || ''}\\n`
    );

    if (event.isE2EE && event.body.trim().toLowerCase() === 'kaisha e2ee test') {
      try {
        const result = await client.api.sendE2EEMessage(
          event.threadID,
          'Kaisha E2EE reply successful.'
        );
        process.stdout.write(`[E2EE REPLY] Sent message ${result.messageID}.\\n`);
      } catch (error) {
        process.stderr.write(`[E2EE REPLY ERROR] ${error.message}\\n`);
      }
    }
  });

  client.events.on('message:react', (event) => {
    process.stdout.write(
      `[REACTION] message=${event.messageID} action=${event.action} reaction=${event.reaction}\n`
    );
  });

  client.events.on('message:edit', (event) => {
    process.stdout.write(
      `[EDIT] message=${event.messageID} body=${event.body}\n`
    );
  });

  client.events.on('message:unsend', (event) => {
    process.stdout.write(`[UNSEND] message=${event.messageID}\n`);
  });

  client.events.on('e2ee:connected', (info) => {
    process.stdout.write(`[E2EE] Connected (device=${info.deviceId}).\n`);
  });

  client.events.on('e2ee:error', (error) => {
    process.stderr.write(`[E2EE ERROR] ${error.message}\n`);
  });

  await client.listen();
  process.stdout.write(
    '[READY] Messenger Sync Queue started. Waiting for E2EE connection and incoming messages.\n'
  );

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[SHUTDOWN] Received ${signal}.\n`);
    client.disconnect();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error) => {
  process.stderr.write(`[FAILED] ${error.stack || error.message}\n`);
  process.exitCode = 1;
});
