'use strict';

// Retry policy: permanent failures must surface unchanged and immediately, while
// transient ones are retried. A rejected Facebook request (4xx) is permanent; a
// transport failure or 5xx is not.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createRetryManager } = require('../src/retry');
const { createRequestManager } = require('../src/request');
const { createSession } = require('../src/session');
const { NetworkError, ValidationError } = require('../src/errors');

function silentLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLogger() };
}

function makeSession() {
  return createSession({
    cookies: { c_user: '100000000000001', xs: 'test-session-value' },
    cookieDetails: [],
    userID: '100000000000001',
    clientID: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    dtsg: 'test-dtsg',
    siteData: 'test-site-data',
  });
}

function fakeHttpClient(handler) {
  const calls = [];
  return {
    calls,
    post: async (url, body, options) => {
      calls.push({ url, body, options });
      return handler({ url, body, options, call: calls.length });
    },
  };
}

test('a non-retriable error keeps its type instead of becoming a NetworkError', async () => {
  let attempts = 0;
  const retry = createRetryManager({ maxAttempts: 3, baseDelayMs: 1, shouldRetry: () => false });

  await assert.rejects(
    retry.execute(async () => {
      attempts += 1;
      throw new ValidationError('threadID must be a non-empty string', 'threadID');
    }),
    (err) => {
      assert.equal(err.constructor.name, 'ValidationError');
      assert.equal(err.field, 'threadID');
      assert.match(err.message, /threadID must be a non-empty string/);
      return true;
    }
  );
  assert.equal(attempts, 1, 'the predicate is honoured: no retry happens');
});

test('a single-attempt manager rethrows the original error', async () => {
  const retry = createRetryManager({ maxAttempts: 1 });
  const original = new RangeError('only one attempt allowed');

  await assert.rejects(
    retry.execute(async () => { throw original; }),
    (err) => {
      assert.equal(err, original, 'the exact error object is rethrown');
      return true;
    }
  );
});

test('an exhausted retry reports how many attempts actually ran', async () => {
  let attempts = 0;
  const retry = createRetryManager({ maxAttempts: 2, baseDelayMs: 1 });

  await assert.rejects(
    retry.execute(async () => {
      attempts += 1;
      throw new NetworkError('socket hang up');
    }),
    (err) => {
      assert.equal(err.constructor.name, 'NetworkError');
      assert.match(err.message, /All 2 attempt\(s\) failed/);
      assert.match(err.message, /socket hang up/);
      assert.ok(err.cause instanceof Error, 'the underlying error is preserved as cause');
      return true;
    }
  );
  assert.equal(attempts, 2);
});

test('a rejected Facebook request is not retried', async () => {
  const http = fakeHttpClient(() => ({ status: 400, data: {} }));
  const manager = createRequestManager(makeSession(), http, silentLogger(), {
    maxRetries: 3,
    retryDelay: 1,
  });

  await assert.rejects(manager.post('https://www.facebook.com/api/graphql/', {}), (err) => {
    assert.equal(err.constructor.name, 'NetworkError');
    assert.equal(err.statusCode, 400);
    return true;
  });
  assert.equal(http.calls.length, 1, 'a 4xx is permanent: no repeated requests');
});

test('a server error is retried and then reported', async () => {
  const http = fakeHttpClient(() => ({ status: 503, data: {} }));
  const manager = createRequestManager(makeSession(), http, silentLogger(), {
    maxRetries: 3,
    retryDelay: 1,
  });

  await assert.rejects(manager.post('https://www.facebook.com/api/graphql/', {}), (err) => {
    assert.equal(err.constructor.name, 'NetworkError');
    assert.match(err.message, /All 3 attempt\(s\) failed/);
    assert.equal(err.cause.statusCode, 503);
    return true;
  });
  assert.equal(http.calls.length, 3, 'a 5xx is transient: retried up to the limit');
});

test('a transport failure without a status code is retried', async () => {
  const http = fakeHttpClient(({ call }) => {
    if (call < 2) throw new NetworkError('read ECONNRESET');
    return { status: 200, data: '{"ok":true}' };
  });
  const manager = createRequestManager(makeSession(), http, silentLogger(), {
    maxRetries: 3,
    retryDelay: 1,
  });

  const result = await manager.post('https://www.facebook.com/api/graphql/', {});
  assert.deepEqual(result, { ok: true });
  assert.equal(http.calls.length, 2, 'the retry succeeds on the second attempt');
});

test('a successful response is returned unchanged and a 403 is permanent', async () => {
  const ok = fakeHttpClient(() => ({ status: 200, data: 'for(;;);{"data":{"ok":1}}' }));
  const manager = createRequestManager(makeSession(), ok, silentLogger(), { maxRetries: 2, retryDelay: 1 });
  assert.deepEqual(await manager.post('https://www.facebook.com/api/graphql/', {}), { data: { ok: 1 } });
  assert.equal(ok.calls.length, 1);

  const forbidden = fakeHttpClient(() => ({ status: 403, data: {} }));
  const manager2 = createRequestManager(makeSession(), forbidden, silentLogger(), { maxRetries: 2, retryDelay: 1 });
  await assert.rejects(manager2.post('https://www.facebook.com/api/graphql/', {}), (err) => {
    assert.equal(err.statusCode, 403);
    return true;
  });
  assert.equal(forbidden.calls.length, 1);
});
