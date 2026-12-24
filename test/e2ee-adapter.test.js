'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createE2EEAdapter } = require('../src/e2ee/adapter');
const { createSession } = require('../src/session');

function makeAdapter(response) {
  const session = createSession({
    userID: '100000000000001',
    dtsg: 'csrf-token',
    siteData: 'site-token',
    cookies: { c_user: '100000000000001', xs: 'session-token' },
    cookieDetails: [
      { name: 'c_user', value: '100000000000001', domain: 'facebook.com', hostOnly: false, path: '/' },
      { name: 'xs', value: 'session-token', domain: 'facebook.com', hostOnly: false, path: '/' }
    ]
  });
  const httpClient = {
    getCookieRecords: () => session.data.cookieDetails.map((item) => ({ ...item })),
    getCookies: () => ({ ...session.data.cookies }),
    setCookieRecords: () => {},
    async post() { return response; },
    async request() { return { status: 200, data: '{}' }; }
  };
  return createE2EEAdapter({
    session,
    httpClient,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    devicePath: '/tmp/kaisha-e2ee-adapter-parser-test.json'
  }).client;
}

test('E2EE GraphQL parser accepts an Axios-parsed object response', async () => {
  const client = makeAdapter({
    status: 200,
    headers: { 'content-type': 'application/json' },
    data: { data: { secure_message_over_wa_cat_query: { encrypted_serialized_cat: 'cat-object' } } }
  });
  assert.equal(await client.fetchCat(), 'cat-object');
  client.disconnect();
});

test('E2EE GraphQL parser accepts XSSI-prefixed JSON text', async () => {
  const client = makeAdapter({
    status: 200,
    headers: { 'content-type': 'text/plain' },
    data: 'for (;;);{"data":{"secure_message_over_wa_cat_query":{"encrypted_serialized_cat":"cat-text"}}}'
  });
  assert.equal(await client.fetchCat(), 'cat-text');
  client.disconnect();
});

test('E2EE GraphQL parser reports safe response metadata for non-JSON responses', async () => {
  const client = makeAdapter({
    status: 200,
    headers: { 'content-type': 'text/html' },
    data: '<!doctype html><title>Login</title>'
  });
  await assert.rejects(
    client.fetchCat(),
    /HTTP 200, content-type text\/html, response-type string/
  );
  client.disconnect();
});
