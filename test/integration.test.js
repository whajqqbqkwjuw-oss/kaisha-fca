'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const appStateText = process.env.KAISHA_APPSTATE_JSON;
const enabled = typeof appStateText === 'string' && appStateText.length > 0;

test('optional live Messenger login and MQTT connection', { skip: !enabled }, async () => {
  let appstate;
  try {
    appstate = JSON.parse(appStateText);
  } catch {
    assert.fail('KAISHA_APPSTATE_JSON must contain a valid JSON cookie array.');
  }

  assert.ok(Array.isArray(appstate), 'AppState must be a JSON array');

  const { login } = require('../src');
  let client;

  try {
    client = await login(
      { type: 'appstate', appstate },
      { logLevel: 'silent', health: { enabled: false } }
    );

    await Promise.race([
      client.listen(),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('MQTT connection timed out after 30 seconds')), 30_000);
        timer.unref?.();
      }),
    ]);

    assert.equal(client.isConnected(), true, 'Messenger MQTT connection should be established');
  } finally {
    if (client) client.disconnect();
    appstate = null;
  }
});
