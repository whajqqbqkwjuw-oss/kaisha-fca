'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { E2EEClient } = require('../src/e2ee/client');
const { DeviceStore } = require('../src/e2ee/store');

test('ICDC registration uses the Messenger E2EE application id and expected form fields', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-icdc-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const store = DeviceStore.fromFile(path.join(directory, 'device.json'));
  const client = new E2EEClient({ userID: '100000000000001' }, {});
  client.store = store;

  const requests = [];
  client.icdcPost = async (endpoint, form) => {
    requests.push({ endpoint, form });
    return { status: 200, wa_device_id: 42 };
  };

  const deviceId = await client.registerDevice('test-cat-token');

  assert.equal(deviceId, 42);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].endpoint, 'fb_register_v2');
  assert.equal(requests[0].form.app_id, '256002347743983');
  assert.equal(requests[0].form.fbid, '100000000000001');
  assert.equal(requests[0].form.device_id, store.facebookUUID);
  assert.equal(requests[0].form.fb_cat, 'test-cat-token');
  const registrationId = Buffer.alloc(4);
  registrationId.writeUInt32BE(store.registrationId);
  const signedPreKeyId = Buffer.alloc(4);
  signedPreKeyId.writeUInt32BE(store.signedPreKey.id);
  assert.equal(requests[0].form.e_regid, registrationId.toString('base64'));
  assert.equal(requests[0].form.e_skey_id, signedPreKeyId.subarray(1).toString('base64'));
  assert.equal(requests[0].form.e_keytype, Buffer.from([5]).toString('base64'));
  assert.equal(requests[0].form.e_ident, store.identityPublic().toString('base64'));
  assert.equal(requests[0].form.e_skey_val, store.signedPreKey.pub);
  assert.equal(requests[0].form.e_skey_sig, store.signedPreKey.signature);
  assert.equal('icdc_list' in requests[0].form, false);
  assert.equal('icdc_seq' in requests[0].form, false);
  assert.equal('ihash' in requests[0].form, false);
});

test('ICDC HTTP errors do not expose response bodies or session data', async () => {
  const client = new E2EEClient({ userID: '100000000000001' }, {
    async request() {
      return {
        statusCode: 404,
        body: 'private response body containing a fake session token',
        headers: { 'content-type': 'text/plain' }
      };
    }
  });

  await assert.rejects(
    client.icdcPost('fb_icdc_fetch', { fbid: '100000000000001' }),
    (error) => {
      assert.match(error.message, /HTTP 404/);
      assert.match(error.message, /content-type text\/plain/);
      assert.doesNotMatch(error.message, /private response body|fake session token/);
      return true;
    }
  );
});
