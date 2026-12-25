'use strict';

// Message delivery: the LightSpeed transport Facebook uses today, the legacy
// HTTP fallback, reply semantics, and the corrected thread_info endpoint.
//
// All transports are mocked. No live Facebook request is made and no delivery
// is claimed that the mock did not confirm.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAPI } = require('../src/api');
const {
  createLightSpeedSender,
  buildReplyMetadata,
  buildTextTask,
  buildRequest,
  classifyResponse,
  LS_APP_ID,
  LS_VERSION_ID,
} = require('../src/lightspeed');
const { DeliveryError, ThreadInfoError } = require('../src/errors');

function silentLogger() {
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  logger.child = () => logger;
  return logger;
}

function makeSession() {
  return {
    data: {
      userID: '100000000000001',
      dtsg: 'dtsg',
      fbDtsgAg: 'ag',
      siteData: 'lsd',
      clientID: 'client-id',
    },
  };
}

/**
 * Minimal fake MQTT manager: records publishes, lets a test answer `/ls_resp`.
 */
function fakeMqtt({ connected = true, respond } = {}) {
  const handlers = new Map();
  const published = [];
  return {
    published,
    handlers,
    isConnected: () => connected,
    on(topic, fn) {
      if (!handlers.has(topic)) handlers.set(topic, new Set());
      handlers.get(topic).add(fn);
    },
    off(topic, fn) {
      const set = handlers.get(topic);
      if (!set) return false;
      const removed = set.delete(fn);
      if (set.size === 0) handlers.delete(topic);
      return removed;
    },
    listenerCount(topic) {
      return handlers.has(topic) ? handlers.get(topic).size : 0;
    },
    publish(topic, payload, options) {
      const parsed = { topic, payload: JSON.parse(payload), options };
      published.push(parsed);
      if (respond) respond(parsed, (frame) => {
        for (const fn of handlers.get('/ls_resp') || []) fn(Buffer.from(JSON.stringify(frame)), '/ls_resp');
      });
      return 1;
    },
  };
}

function lsResp(requestID, payload) {
  return { request_id: requestID, payload, type: 3 };
}

// ─── protocol building blocks ───────────────────────────────────────────────

test('reply metadata matches the captured web-client shape', () => {
  assert.deepEqual(buildReplyMetadata('mid.$abc'), {
    reply_source_id: 'mid.$abc',
    reply_source_type: 1,
    reply_type: 0,
    reply_source_attachment_id: null,
  });
  assert.equal(buildReplyMetadata(null), null);
  assert.equal(buildReplyMetadata(''), null);
});

test('a text task carries the label, queue and reply metadata only for replies', () => {
  const plain = buildTextTask({ threadID: '42', text: 'hi', otid: '123' });
  assert.equal(plain.label, '46');
  assert.equal(plain.queue_name, '42');
  assert.equal(plain.task_id, 0);
  const plainPayload = JSON.parse(plain.payload);
  assert.equal(plainPayload.text, 'hi');
  assert.equal(plainPayload.otid, '123');
  assert.equal('reply_metadata' in plainPayload, false);

  const reply = buildTextTask({ threadID: '42', text: 'hi', otid: '123', replyToMessageID: 'mid.$1' });
  assert.equal(JSON.parse(reply.payload).reply_metadata.reply_source_id, 'mid.$1');
});

test('the /ls_req envelope matches the protocol', () => {
  const task = buildTextTask({ threadID: '42', text: 'x', otid: '1' });
  const request = buildRequest({ task, epochID: '999', requestID: 7 });
  assert.equal(request.app_id, LS_APP_ID);
  assert.equal(request.request_id, 7);
  assert.equal(request.type, 3);
  const payload = JSON.parse(request.payload);
  assert.deepEqual(payload.tasks, [task]);
  assert.equal(payload.epoch_id, '999');
  assert.equal(payload.version_id, LS_VERSION_ID);
  assert.equal(payload.data_trace_id, null);
});

test('classifyResponse recognises success, e2ee, stale client and noise', () => {
  assert.equal(classifyResponse(lsResp(1, '{"x":{"replaceOptimsiticMessage":"mid.$abc"}}')).status, 'ok');
  assert.equal(classifyResponse(lsResp(1, '{"replaceOptimsiticMessage":"mid.$abc"}')).messageID, 'mid.$abc');
  assert.equal(classifyResponse(lsResp(1, '{"error":"cutoverHandleInvalidSendToOpen"}')).status, 'e2ee');
  assert.equal(classifyResponse(lsResp(1, '{"error":"forceWebClientRefresh"}')).status, 'stale-client');
  assert.equal(classifyResponse(lsResp(1, '{"progress":1}')).status, 'pending');
  assert.equal(classifyResponse('not json').status, 'error');
});

// ─── sender ─────────────────────────────────────────────────────────────────

test('sendText publishes one task and resolves with the confirmed message ID', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$ok"}')) });
  const sender = createLightSpeedSender({ mqtt, logger: silentLogger(), timeoutMs: 1000 });

  const result = await sender.sendText({ threadID: '42', text: 'hello', otid: '555' });

  assert.equal(result.messageID, 'mid.$ok');
  assert.equal(result.transport, 'lightspeed');
  assert.equal(result.threadID, '42');
  assert.equal(mqtt.published.length, 1);
  assert.equal(mqtt.published[0].topic, '/ls_req');
  assert.deepEqual(mqtt.published[0].options, { qos: 1, retain: false });
  assert.equal(mqtt.listenerCount('/ls_resp'), 0, 'the response listener must be removed');
});

test('sendText includes reply_metadata when replying', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$r"}')) });
  const sender = createLightSpeedSender({ mqtt, logger: silentLogger(), timeoutMs: 1000 });

  await sender.sendText({ threadID: '42', text: 'reply', otid: '1', replyToMessageID: 'mid.$orig' });

  const task = JSON.parse(JSON.parse(mqtt.published[0].payload.payload).tasks[0].payload);
  assert.equal(task.reply_metadata.reply_source_id, 'mid.$orig');
  assert.equal(task.reply_metadata.reply_source_type, 1);
});

test('a thread requiring E2EE surfaces e2eeRequired instead of a timeout', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"error":"cutoverHandleInvalidSendToOpen"}')) });
  const sender = createLightSpeedSender({ mqtt, logger: silentLogger(), timeoutMs: 1000 });

  await assert.rejects(
    sender.sendText({ threadID: '42', text: 'x' }),
    (err) => {
      assert.ok(err instanceof DeliveryError);
      assert.equal(err.e2eeRequired, true);
      assert.equal(err.reason, 'e2ee-required');
      return true;
    },
  );
  assert.equal(mqtt.listenerCount('/ls_resp'), 0);
});

test('a stale client version is reported explicitly', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"error":"forceWebClientRefresh"}')) });
  const sender = createLightSpeedSender({ mqtt, logger: silentLogger(), timeoutMs: 1000 });

  await assert.rejects(
    sender.sendText({ threadID: '42', text: 'x' }),
    (err) => err.reason === 'stale-client-version' && err.message.includes(LS_VERSION_ID),
  );
});

test('an unanswered request times out and cleans up its listener', async () => {
  const mqtt = fakeMqtt();
  const sender = createLightSpeedSender({ mqtt, logger: silentLogger(), timeoutMs: 20 });

  await assert.rejects(
    sender.sendText({ threadID: '42', text: 'x' }),
    (err) => err instanceof DeliveryError && err.reason === 'timeout',
  );
  assert.equal(mqtt.listenerCount('/ls_resp'), 0);
});

test('responses for other requests are ignored', async () => {
  const mqtt = fakeMqtt({
    respond: (posted, emit) => {
      emit(lsResp(posted.payload.request_id + 99, '{"replaceOptimsiticMessage":"mid.$other"}'));
      emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$mine"}'));
    },
  });
  const sender = createLightSpeedSender({ mqtt, logger: silentLogger(), timeoutMs: 1000 });
  const result = await sender.sendText({ threadID: '42', text: 'x' });
  assert.equal(result.messageID, 'mid.$mine');
});

test('sendText validates its arguments and refuses without a connection', async () => {
  const sender = createLightSpeedSender({ mqtt: fakeMqtt(), logger: silentLogger(), timeoutMs: 50 });
  await assert.rejects(sender.sendText({ threadID: '', text: 'x' }), (err) => err.code === 'FB_MESSAGE_DELIVERY_FAILED' || err.name === 'ValidationError');
  await assert.rejects(sender.sendText({ threadID: '1', text: 5 }), /text must be a string/);
  await assert.rejects(sender.sendText({ threadID: '1', text: 'x', replyToMessageID: '' }), /replyToMessageID/);

  const offline = createLightSpeedSender({ mqtt: fakeMqtt({ connected: false }), logger: silentLogger() });
  assert.equal(offline.isAvailable(), false);
  await assert.rejects(offline.sendText({ threadID: '1', text: 'x' }), /MQTT connection/);
});

// ─── api.js integration ─────────────────────────────────────────────────────

function mockHttp({ send, threadInfo } = {}) {
  const calls = [];
  const client = {
    calls,
    async post(url, body, options) {
      calls.push({ url, body, options });
      const reply = typeof send === 'function' ? send(url, body, calls.length) : send;
      if (url.includes('thread_info')) {
        return typeof threadInfo === 'function' ? threadInfo(calls.length) : (threadInfo || { status: 200, data: '{"payload":{"threads":[]}}' });
      }
      return reply || { status: 200, data: '{"message_id":"mid.$legacy"}' };
    },
    async request(config) {
      calls.push({ url: config.url, config });
      return send || { status: 200, data: '{}' };
    },
  };
  return client;
}

function apiWith({ mqtt, http = mockHttp() } = {}) {
  return createAPI(makeSession(), http, silentLogger(), mqtt ? { mqtt, sendTimeoutMs: 500 } : {});
}

test('replyMessage sends over LightSpeed when the MQTT connection is available', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$reply"}')) });
  const http = mockHttp();
  const api = apiWith({ mqtt, http });

  const result = await api.replyMessage('42', 'thanks!', 'mid.$parent');

  assert.equal(result.messageID, 'mid.$reply');
  assert.equal(http.calls.length, 0, 'the removed legacy endpoint must not be used');
  const task = JSON.parse(JSON.parse(mqtt.published[0].payload.payload).tasks[0].payload);
  assert.equal(task.text, 'thanks!');
  assert.equal(task.reply_metadata.reply_source_id, 'mid.$parent');
});

test('sendMessage uses LightSpeed for plain text', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$plain"}')) });
  const api = apiWith({ mqtt, http: mockHttp() });

  const result = await api.sendMessage('42', 'hello');
  assert.equal(result.messageID, 'mid.$plain');
});

test('replyMessage falls back to the legacy endpoint with a complete form', async () => {
  const http = mockHttp({ send: { status: 200, data: '{"message_id":"mid.$legacy"}' } });
  const api = apiWith({ http });

  const result = await api.replyMessage('42', 'hi', 'mid.$parent');
  assert.equal(result.messageID, 'mid.$legacy');

  const form = new URLSearchParams(http.calls[0].body);
  assert.equal(http.calls[0].url, 'https://www.facebook.com/messaging/send/');
  assert.equal(form.get('thread_fbid'), '42');
  assert.equal(form.get('replied_to_message_id'), 'mid.$parent');
  assert.equal(form.get('action_type'), 'ma-type:user-generated-message');
  assert.equal(form.get('author'), 'fbid:100000000000001');
  assert.ok(form.get('offline_threading_id'), 'an offline threading ID is required');
  assert.equal(form.get('offline_threading_id'), form.get('message_id'));
  assert.equal(form.get('source'), 'source:chat:web');
});

test('a 404 from the legacy endpoint explains the removed endpoint and the fix', async () => {
  const http = mockHttp({ send: { status: 404, data: '<html>Not Found</html>' } });
  const api = apiWith({ http });

  await assert.rejects(
    api.replyMessage('42', 'hi', 'mid.$parent'),
    (err) => {
      assert.ok(err instanceof DeliveryError);
      assert.equal(err.statusCode, 404);
      assert.equal(err.reason, 'endpoint-removed');
      assert.match(err.message, /removed the legacy \/messaging\/send\/ endpoint/);
      assert.match(err.message, /listen\(\)/);
      return true;
    },
  );
});

test('a 200 without a message ID is a failure, never a silent success', async () => {
  const http = mockHttp({ send: { status: 200, data: '{"payload":{"actions":[]}}' } });
  const api = apiWith({ http });

  await assert.rejects(
    api.replyMessage('42', 'hi', 'mid.$parent'),
    (err) => err instanceof DeliveryError && err.reason === 'unconfirmed',
  );
  await assert.rejects(
    api.sendMessage('42', 'hi'),
    (err) => err instanceof DeliveryError && err.reason === 'unconfirmed',
  );
});

test('an application-level error payload is surfaced', async () => {
  const http = mockHttp({ send: { status: 200, data: '{"error":1357004}' } });
  const api = apiWith({ http });
  await assert.rejects(api.sendMessage('42', 'hi'), (err) => err.reason === 'rejected' && /1357004/.test(err.message));
});

test('send and reply validate their arguments before any request', async () => {
  const http = mockHttp();
  const api = apiWith({ http });

  await assert.rejects(api.sendMessage('', 'hi'), (err) => err instanceof DeliveryError && /threadID/.test(err.message));
  await assert.rejects(api.sendMessage('42', 42), (err) => /message must be a string/.test(err.message));
  await assert.rejects(api.replyMessage('42', 'hi', ''), (err) => /replyToMessageID/.test(err.message));
  await assert.rejects(api.quoteReply('42', 'mid.$1', 'quote', '   '), (err) => /replyBody/.test(err.message));
  assert.equal(http.calls.length, 0);
});

test('quoteReply sends the quoted body as a reply', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$q"}')) });
  const api = apiWith({ mqtt, http: mockHttp() });

  const result = await api.quoteReply('42', 'mid.$parent', 'hello', 'world');
  assert.equal(result.messageID, 'mid.$q');
  const task = JSON.parse(JSON.parse(mqtt.published[0].payload.payload).tasks[0].payload);
  assert.equal(task.text, '> hello\nworld');
  assert.equal(task.reply_metadata.reply_source_id, 'mid.$parent');
});

// ─── thread_info ────────────────────────────────────────────────────────────

function threadInfoBody(thread = {}) {
  return JSON.stringify({
    payload: {
      threads: [{
        thread_fbid: '42',
        name: 'Kaisha Testers',
        thread_type: 'GROUP',
        participants: [{ fbid: '1' }, { fbid: '2' }],
        image_src: 'https://img/42.jpg',
        message_count: 17,
        ...thread,
      }],
    },
  });
}

test('fetchThreadInfo uses the Mercury endpoint and parses the payload', async () => {
  const http = mockHttp({ threadInfo: { status: 200, data: 'for (;;); ' + threadInfoBody() } });
  const api = apiWith({ http });

  const info = await api.fetchThreadInfo('42');

  assert.equal(http.calls[0].url, 'https://www.facebook.com/ajax/mercury/thread_info.php');
  const form = new URLSearchParams(http.calls[0].body);
  assert.equal(form.get('client'), 'mercury');
  assert.equal(form.get('threads[thread_fbids][0]'), '42');
  assert.equal(form.get('threads[user_fbids][0]'), '42');

  assert.equal(info.name, 'Kaisha Testers');
  assert.equal(info.isGroup, true);
  assert.deepEqual(info.participantIDs, ['1', '2']);
  assert.equal(info.imageSrc, 'https://img/42.jpg');
  assert.equal(info.messageCount, 17);
  assert.equal(info.attempts, 1);
});

test('a 5xx is retried with backoff and can succeed', async () => {
  let attempt = 0;
  const http = mockHttp({
    threadInfo: () => {
      attempt += 1;
      return attempt === 1
        ? { status: 500, data: 'internal error' }
        : { status: 200, data: threadInfoBody() };
    },
  });
  const api = apiWith({ http });

  const info = await api.fetchThreadInfo('42', { retryDelayMs: 1 });
  assert.equal(info.attempts, 2);
  assert.equal(attempt, 2);
});

test('a 4xx is permanent and is not retried', async () => {
  const http = mockHttp({ threadInfo: { status: 404, data: 'nope' } });
  const api = apiWith({ http });

  await assert.rejects(
    api.fetchThreadInfo('42', { retries: 3, retryDelayMs: 1 }),
    (err) => {
      assert.ok(err instanceof ThreadInfoError);
      assert.equal(err.statusCode, 404);
      assert.equal(err.attempts, 1);
      return true;
    },
  );
  assert.equal(http.calls.length, 1);
});

test('exhausted retries fail with the attempt count', async () => {
  const http = mockHttp({ threadInfo: { status: 503, data: 'unavailable' } });
  const api = apiWith({ http });

  await assert.rejects(
    api.fetchThreadInfo('42', { retries: 2, retryDelayMs: 1 }),
    (err) => {
      assert.ok(err instanceof ThreadInfoError);
      assert.equal(err.attempts, 3);
      assert.equal(err.statusCode, 503);
      return true;
    },
  );
  assert.equal(http.calls.length, 3);
});

test('invalid JSON, error payloads and empty thread lists are typed failures', async () => {
  const cases = [
    ['<html>oops</html>', /not valid JSON/],
    ['{"error":1357004}', /rejected the lookup/],
    ['{"payload":{"threads":[]}}', /no thread data/],
  ];

  for (const [body, pattern] of cases) {
    const api = apiWith({ http: mockHttp({ threadInfo: { status: 200, data: body } }) });
    await assert.rejects(api.fetchThreadInfo('42', { retries: 0 }), (err) => (
      err instanceof ThreadInfoError && pattern.test(err.message)
    ));
  }
});

test('fetchThreadInfo validates the thread ID', async () => {
  const api = apiWith({ http: mockHttp() });
  await assert.rejects(api.fetchThreadInfo(''), (err) => err instanceof ThreadInfoError);
  await assert.rejects(api.fetchThreadInfo(null), (err) => err instanceof ThreadInfoError);
});

test('a failed thread lookup does not break sending', async () => {
  const mqtt = fakeMqtt({ respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"replaceOptimsiticMessage":"mid.$ok"}')) });
  const api = apiWith({ mqtt, http: mockHttp({ threadInfo: { status: 500, data: 'boom' } }) });

  await assert.rejects(api.fetchThreadInfo('42', { retries: 0 }), ThreadInfoError);
  const sent = await api.sendMessage('42', 'still works');
  assert.equal(sent.messageID, 'mid.$ok');
});
