'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const kaisha = require('../src');
const { loadConfig, DEFAULTS } = require('../src/config');
const { createClientID, createSession, loadFromAppState } = require('../src/session');
const { createCacheManager } = require('../src/cache');
const { createRetryManager } = require('../src/retry');
const { createRequestManager } = require('../src/request');
const { createSecureStorage, createCredentialVault } = require('../src/secure');
const { createLogger } = require('../src/logger');
const { createHealthMonitor } = require('../src/health');
const errors = require('../src/errors');

test('package entry point loads and exposes the documented primary APIs', () => {
  assert.equal(typeof kaisha.login, 'function');
  assert.equal(typeof kaisha.createSession, 'function');
  assert.equal(typeof kaisha.loadFromAppState, 'function');
  assert.equal(typeof kaisha.createCacheManager, 'function');
  assert.equal(typeof kaisha.createRetryManager, 'function');
  assert.equal(typeof kaisha.createRequestManager, 'function');
  assert.equal(typeof kaisha.createSecureStorage, 'function');
  assert.equal(typeof kaisha.createLogger, 'function');
  for (const name of [
    'AuthenticationError', 'NetworkError', 'ConnectionError',
    'SessionError', 'ConfigurationError', 'ValidationError',
  ]) {
    assert.equal(typeof kaisha[name], 'function', name);
  }
});

test('configuration resolves defaults and nested overrides without mutating defaults', () => {
  const config = loadConfig({ logLevel: 'silent', health: { enabled: false } });
  assert.equal(config.logLevel, 'silent');
  assert.equal(config.timeout, DEFAULTS.timeout);
  assert.equal(config.health.enabled, false);
  assert.equal(DEFAULTS.health.enabled, true);
});

test('configuration rejects invalid log levels and out-of-range values', () => {
  assert.throws(() => loadConfig({ logLevel: 'verbose' }), errors.ConfigurationError);
  assert.throws(() => loadConfig({ timeout: 99 }), errors.ConfigurationError);
  assert.throws(() => loadConfig({ maxRetries: 21 }), errors.ConfigurationError);
  assert.throws(() => loadConfig({ health: { enabled: true, intervalMs: 10 } }), errors.ConfigurationError);
});

test('AppState conversion extracts cookies and user ID', () => {
  const session = loadFromAppState([
    { name: 'c_user', value: '123456' },
    { name: 'xs', value: 'session-token' },
    null,
    { name: 'ignored', value: 123 },
  ]);
  assert.equal(session.data.userID, '123456');
  assert.equal(session.getCookie('xs'), 'session-token');
  assert.equal(session.isValid(), false);
});

test('Messenger MQTT client identifiers are UUIDs', () => {
  const first = createClientID();
  const second = createClientID();
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(first, second);
});

test('AppState conversion rejects missing c_user and non-array input', () => {
  assert.throws(() => loadFromAppState([]), /c_user/);
  assert.throws(() => loadFromAppState({}), errors.SessionError);
});

test('session merges cookies, validates required fields, and serializes a copy', () => {
  const session = createSession({
    userID: '123',
    dtsg: 'token',
    cookies: { c_user: '123' },
  });
  assert.equal(session.isValid(), true);
  session.mergeCookies({ xs: 'abc' });
  assert.equal(session.getCookie('xs'), 'abc');
  const json = session.toJSON();
  json.cookies.xs = 'changed';
  assert.equal(session.getCookie('xs'), 'abc');
});

test('cache supports set/get, TTL, eviction, statistics, and cleanup', async () => {
  const cache = createCacheManager({ defaultTtlMs: 0, maxSize: 2 });
  try {
    cache.set('a', 1);
    cache.set('b', 2);
    assert.equal(cache.get('a'), 1);
    cache.set('c', 3);
    assert.equal(cache.get('a'), undefined);
    assert.deepEqual(cache.keys(), ['b', 'c']);
    assert.equal(cache.stats().evictions, 1);

    cache.set('short', 'value', 15);
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(cache.get('short'), undefined);

    const loaded = await cache.getOrFetch('loaded', async () => 42);
    assert.equal(loaded, 42);
    assert.equal(cache.get('loaded'), 42);
    cache.clear();
    assert.equal(cache.stats().size, 0);
  } finally {
    cache.stop();
  }
});

test('cache rejects invalid options and empty keys', () => {
  assert.throws(() => createCacheManager({ maxSize: -1 }), errors.ConfigurationError);
  const cache = createCacheManager();
  try {
    assert.throws(() => cache.set('', 'value'), errors.ConfigurationError);
  } finally {
    cache.stop();
  }
});

test('retry manager retries transient failures and returns successful result', async () => {
  let calls = 0;
  const retry = createRetryManager({
    maxAttempts: 3,
    baseDelayMs: 0,
    maxDelayMs: 0,
    jitterMs: 0,
  });
  const value = await retry.execute(async () => {
    calls += 1;
    if (calls < 3) throw new Error('temporary');
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
});

test('retry manager respects shouldRetry and wraps exhausted attempts', async () => {
  let calls = 0;
  const noRetry = createRetryManager({
    maxAttempts: 4,
    baseDelayMs: 0,
    jitterMs: 0,
    shouldRetry: () => false,
  });
  // A permanent failure is rethrown unchanged: wrapping it in a NetworkError
  // would claim retries were exhausted and hide the original error type.
  await assert.rejects(
    noRetry.execute(async () => { calls += 1; throw new Error('permanent'); }),
    (err) => {
      assert.equal(err instanceof errors.NetworkError, false);
      assert.equal(err.message, 'permanent');
      return true;
    }
  );
  assert.equal(calls, 1, 'shouldRetry refuses: exactly one attempt is made');

  const exhausted = createRetryManager({
    maxAttempts: 2,
    baseDelayMs: 0,
    jitterMs: 0,
  });
  await assert.rejects(
    exhausted.execute(async () => { throw new Error('offline'); }),
    /All 2 attempt\(s\) failed/
  );
});

test('retry manager validates maxAttempts', () => {
  assert.throws(() => createRetryManager({ maxAttempts: 0 }), /maxAttempts/);
});

test('request manager builds signed form data and parses Facebook JSON responses', () => {
  const session = createSession({
    userID: '123',
    dtsg: 'abc',
    fbDtsgAg: 'ag-token',
    siteData: 'lsd-token',
    cookies: { c_user: '123' },
  });
  const logger = { warn() {}, info() {}, error() {} };
  const manager = createRequestManager(session, { post: async () => ({ status: 200, data: '{}' }) }, logger, {
    maxRetries: 1,
    retryDelay: 100,
    cacheTtlMs: 0,
  });
  const body = new URLSearchParams(manager.buildBody({ sample: 'value' }));
  assert.equal(body.get('fb_dtsg'), 'abc');
  assert.equal(body.get('__user'), '123');
  assert.equal(body.get('sample'), 'value');
  assert.deepEqual(manager.parseFB('for(;;);{"success":true}'), { success: true });
  assert.throws(() => manager.parseFB('not-json'), errors.NetworkError);
  manager.clearCache();
});

test('encrypted storage round-trips data and rejects an incorrect passphrase', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-test-'));
  const file = path.join(directory, 'session.enc');
  try {
    const storage = createSecureStorage(file, 'test-only-passphrase');
    storage.save({ account: 'test', count: 3 });
    assert.deepEqual(storage.load(), { account: 'test', count: 3 });
    assert.throws(() => createSecureStorage(file, 'wrong-passphrase').load());
    storage.delete();
    assert.equal(storage.exists(), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('credential vault persists and reloads entries', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-vault-'));
  const file = path.join(directory, 'vault.enc');
  try {
    const vault = createCredentialVault(file, 'vault-test-passphrase');
    vault.set('token', 'secret-value');
    vault.save();
    const restored = createCredentialVault(file, 'vault-test-passphrase');
    restored.load();
    assert.equal(restored.get('token'), 'secret-value');
    restored.remove('token');
    assert.equal(restored.get('token'), undefined);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('logger exposes child and structured-field loggers and supports silent mode', () => {
  const logger = createLogger({ namespace: 'Test', level: 'silent' });
  assert.equal(typeof logger.child('Child').info, 'function');
  assert.equal(typeof logger.withFields({ requestId: 'unit' }).warn, 'function');
  assert.doesNotThrow(() => logger.info('this output is suppressed'));
});

test('health monitor reports state and can be stopped without opening a connection', async () => {
  const logger = { warn() {}, info() {}, error() {} };
  const monitor = createHealthMonitor({
    isConnected: () => true,
    logger,
    config: { autoRecover: false, timeoutMs: 500 },
  });
  const report = await monitor.check();
  assert.equal(report.status, 'healthy');
  assert.equal(report.isConnected, true);
  monitor.start();
  monitor.stop();
  assert.equal(monitor.report().status, 'healthy');
});
