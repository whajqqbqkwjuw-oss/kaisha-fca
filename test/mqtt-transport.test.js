'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const mqtt = require('../src/mqtt');

test('Messenger MQTT uses the Facebook realtime endpoint and browser origin', () => {
  assert.equal(mqtt._MQTT_HOST, 'wss://edge-chat.facebook.com/chat');
  assert.equal(mqtt._MQTT_ORIGIN, 'https://www.facebook.com');
});

test('Messenger MQTT URL contains the session ID without guessed region or cid parameters', () => {
  const url = new URL(mqtt._buildMqttUrl(123456789));
  assert.equal(url.origin, 'wss://edge-chat.facebook.com');
  assert.equal(url.pathname, '/chat');
  assert.equal(url.searchParams.get('sid'), '123456789');
  assert.equal(url.searchParams.has('region'), false);
  assert.equal(url.searchParams.has('cid'), false);
});
