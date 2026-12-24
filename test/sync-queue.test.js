'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mqtt = require('../src/mqtt');
const { createAPI } = require('../src/api');
const { createSession } = require('../src/session');

function logger() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

function makeSession() {
  return createSession({
    userID: '100000000000001',
    dtsg: 'csrf-token',
    fbDtsgAg: 'csrf-ag',
    siteData: 'site-token',
    cookies: { c_user: '100000000000001', xs: 'session-cookie' },
  });
}

test('MQTT PUBLISH packet encodes QoS 1 topic, packet ID, and UTF-8 payload', () => {
  const packet = mqtt._buildPublishPacket(
    '/messenger_sync_create_queue',
    '{"sync_api_version":10}',
    { qos: 1, retain: false },
    513
  );

  assert.equal(packet[0], 0x32);
  const remaining = mqtt._decodeRemainingLength(packet);
  assert.ok(remaining);
  const topicLength = packet.readUInt16BE(remaining.offset);
  const topicStart = remaining.offset + 2;
  assert.equal(packet.subarray(topicStart, topicStart + topicLength).toString(), '/messenger_sync_create_queue');
  const packetIDOffset = topicStart + topicLength;
  assert.equal(packet.readUInt16BE(packetIDOffset), 513);
  assert.equal(packet.subarray(packetIDOffset + 2).toString(), '{"sync_api_version":10}');
});

test('MQTT PUBLISH packet supports QoS 0 binary payloads', () => {
  const payload = Buffer.from([0x00, 0x01, 0xff]);
  const packet = mqtt._buildPublishPacket('/test/topic', payload);
  assert.equal(packet[0], 0x30);
  const remaining = mqtt._decodeRemainingLength(packet);
  const topicLength = packet.readUInt16BE(remaining.offset);
  const payloadOffset = remaining.offset + 2 + topicLength;
  assert.deepEqual(packet.subarray(payloadOffset), payload);
});

test('MQTT PUBLISH rejects invalid topic names and invalid QoS 1 identifiers', () => {
  assert.throws(() => mqtt._buildPublishPacket('/bad/+', 'x'), /without wildcards/);
  assert.throws(() => mqtt._buildPublishPacket('/topic', 'x', { qos: 1 }), /packet ID/);
  assert.throws(() => mqtt._buildPublishPacket('/topic', 'x', { qos: 2 }, 1), /QoS 0 or 1/);
});

test('fetchSyncSequenceId reads the sequence ID from Facebook batch GraphQL response', async () => {
  let request;
  const httpClient = {
    async post(url, body, options) {
      request = { url, body, options };
      return {
        status: 200,
        data:
          '{"o0":{"data":{"viewer":{"message_threads":{"sync_sequence_id":"4242"}}}}}\\r\\n' +
          '{"successful_results":1,"error_results":0}',
      };
    },
  };
  const api = createAPI(makeSession(), httpClient, logger());
  assert.equal(await api.fetchSyncSequenceId(), '4242');
  assert.equal(request.url, 'https://www.facebook.com/api/graphqlbatch/');
  const form = new URLSearchParams(request.body);
  assert.equal(form.get('av'), '100000000000001');
  const queries = JSON.parse(form.get('queries'));
  assert.equal(queries.o0.doc_id, '1349387578499440');
  assert.equal(queries.o0.query_params.includeSeqID, true);
  assert.equal(queries.o0.query_params.limit, 1);
  assert.equal(request.options.headers.origin, 'https://www.facebook.com');
});

test('fetchSyncSequenceId rejects empty, malformed, and failed batch responses', async (t) => {
  const cases = [
    { name: 'empty response', data: 'for (;;);{"__ar":1,"payload":{}}', pattern: /did not contain|empty response/ },
    { name: 'malformed response', data: 'not-json', pattern: /not valid JSON/ },
    {
      name: 'GraphQL batch error',
      data: '{"o0":{"errors":[{"message":"Rejected"}]}}\\n{"successful_results":0,"error_results":1}',
      pattern: /rejected.*GraphQL request/i,
    },
  ];

  for (const entry of cases) {
    await t.test(entry.name, async () => {
      const api = createAPI(makeSession(), {
        async post() { return { status: 200, data: entry.data }; },
      }, logger());
      await assert.rejects(api.fetchSyncSequenceId(), entry.pattern);
    });
  }
});
