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

test('E2EE configuration defaults to enabled with a private device file path', () => {
  const config = loadConfig({ health: { enabled: false } });
  assert.equal(config.e2eeEnabled, true);
  assert.match(config.e2eeDevicePath, /e2ee_device\.json$/);
  assert.throws(() => loadConfig({ e2eeEnabled: 'true' }), /e2eeEnabled/);
  assert.throws(() => loadConfig({ e2eeDevicePath: '' }), /e2eeDevicePath/);
});

test('E2EE public event names are registered', () => {
  assert.equal(VALID_EVENTS.has('e2ee:connected'), true);
  assert.equal(VALID_EVENTS.has('e2ee:error'), true);
  assert.equal(VALID_EVENTS.has('message:edit'), true);
});
