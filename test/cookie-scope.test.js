'use strict';

// Cookie scoping: a session cookie that has no domain-scoped record (an appstate
// entry exported without `domain`) must still be sent. Dropping it makes the
// MQTT CONNECT and GraphQL requests unauthenticated.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { loadFromAppState } = require('../src/session');
const {
  cookieHeader,
  cookieHeaderWithFallback,
  normalizeCookieRecord,
} = require('../src/cookies');
const { createMqttManager } = require('../src/mqtt');

const MQTT_URL = 'wss://edge-chat.facebook.com/chat';

function silentLogger() {
  const noop = () => {};
  return { debug: noop, info: noop, warn: noop, error: noop, child: () => silentLogger() };
}

function parseHeader(header) {
  return Object.fromEntries(
    header
      .split('; ')
      .filter(Boolean)
      .map((pair) => {
        const index = pair.indexOf('=');
        return [pair.slice(0, index), pair.slice(index + 1)];
      })
  );
}

test('a cookie without a scoped record is still sent, while scoping is preserved', () => {
  const records = [
    normalizeCookieRecord({ name: 'c_user', value: '1', domain: '.facebook.com', path: '/' }),
    // Scoped to another domain: must not leak to the broker.
    normalizeCookieRecord({ name: 'messenger_only', value: 'x', domain: '.messenger.com', path: '/' }),
  ];
  const jar = { c_user: '1', xs: 'session-token', messenger_only: 'x' };

  const header = cookieHeaderWithFallback(records, jar, MQTT_URL);
  const parsed = parseHeader(header);

  assert.equal(parsed.c_user, '1', 'scoped cookie is sent');
  assert.equal(parsed.xs, 'session-token', 'unscoped session cookie is not dropped');
  assert.equal(parsed.messenger_only, undefined, 'a record scoped elsewhere still excludes the cookie');

  // Nothing is duplicated and the value comes from the session, not a stale record.
  assert.equal(header.split('xs=').length, 2, 'xs appears exactly once');
});

test('the flat jar alone is sent when no record matches the target', () => {
  const header = cookieHeaderWithFallback([], { c_user: '1', xs: 'token' }, MQTT_URL);
  assert.deepEqual(parseHeader(header), { c_user: '1', xs: 'token' });
});

test('a mixed appstate produces a complete MQTT CONNECT Cookie header', async () => {
  // One scoped cookie and two that lost their domain.
  const session = loadFromAppState([
    { name: 'c_user', value: '100000000000001', domain: '.facebook.com', path: '/' },
    { name: 'xs', value: 'test-session-token' },
    { name: 'datr', value: 'test-device-token' },
  ]);

  assert.equal(session.data.cookieDetails.length, 1, 'only the scoped cookie has a record');
  // The record-only header would have been incomplete; this is the bug that was
  // fixed, kept as an explicit contrast.
  assert.equal(parseHeader(cookieHeader(session.data.cookieDetails, MQTT_URL)).xs, undefined);

  let capturedCookies = null;
  class FakeSocket extends EventEmitter {
    constructor(url, options) {
      super();
      this.url = url;
      this.options = options;
      this.readyState = 0;
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  const manager = createMqttManager(session, silentLogger(), {
    createSocket: (url, options) => {
      capturedCookies = options.headers.Cookie;
      return new FakeSocket(url, options);
    },
  });

  manager.connect();
  const parsed = parseHeader(capturedCookies);
  assert.equal(parsed.c_user, '100000000000001');
  assert.equal(parsed.xs, 'test-session-token', 'the session cookie reaches the broker');
  assert.equal(parsed.datr, 'test-device-token');

  manager.disconnect();
});
