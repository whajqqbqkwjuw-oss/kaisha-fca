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


test('ICDC registration uses one fb_register_v2 form request with cross-site metadata', async () => {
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
  let captured;
  const httpClient = {
    getCookieRecords: () => session.data.cookieDetails.map((item) => ({ ...item })),
    getCookies: () => ({ ...session.data.cookies }),
    setCookieRecords: () => {},
    async post() { return { status: 200, data: '{}' }; },
    async request(config) {
      captured = config;
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        data: JSON.stringify({ status: 200, wa_device_id: 42 })
      };
    }
  };
  const { client } = createE2EEAdapter({
    session,
    httpClient,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    devicePath: '/tmp/kaisha-e2ee-icdc-request-test.json'
  });

  const registerForm = {
    fbid: '100000000000001',
    fb_cat: 'cat-token',
    app_id: '256002347743983',
    device_id: 'device-uuid',
    e_regid: 'AAAAAQ==',
    e_keytype: 'BQ==',
    e_ident: 'identity-public-key',
    e_skey_id: 'AAAB',
    e_skey_val: 'signed-prekey-public',
    e_skey_sig: 'signed-prekey-signature'
  };
  const response = await client.icdcPost('fb_register_v2', registerForm);
  assert.equal(response.wa_device_id, 42);

  assert.equal(captured.method, 'POST');
  assert.equal(captured.headers['content-type'], 'application/x-www-form-urlencoded; charset=UTF-8');
  assert.equal(captured.headers['sec-fetch-dest'], 'empty');
  assert.equal(captured.headers['sec-fetch-mode'], 'cors');
  assert.equal(captured.headers['sec-fetch-site'], 'cross-site');
  assert.equal(captured.headers.Origin, 'https://www.messenger.com');
  assert.equal(captured.headers.Referer, 'https://www.messenger.com/messages/');
  assert.equal(
    captured.data,
    'fbid=100000000000001&fb_cat=cat-token&app_id=256002347743983&device_id=device-uuid&e_regid=AAAAAQ%3D%3D&e_keytype=BQ%3D%3D&e_ident=identity-public-key&e_skey_id=AAAB&e_skey_val=signed-prekey-public&e_skey_sig=signed-prekey-signature'
  );
  assert.equal(captured.data.includes('icdc_list='), false);
  assert.equal(captured.data.includes('icdc_seq='), false);
  assert.equal(captured.data.includes('ihash='), false);
  client.disconnect();
});
