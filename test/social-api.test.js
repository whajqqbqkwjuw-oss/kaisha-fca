'use strict';

// Social / profile capabilities added for bot compatibility:
//   editMessage (LightSpeed label 742), setBio (ProfileCometSetBioMutation),
//   setPostReaction (CometUFIFeedbackReactMutation via groups.react),
//   createPost (ComposerStoryCreateMutation), getUserID (typeahead search),
//   and reactToMessage's (messageID, reaction) shorthand.
//
// Everything is mocked: the MQTT broker, the GraphQL relay and the HTTP client.
// A call only resolves when the mock acknowledged it, so no test claims a live
// Facebook delivery.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAPI } = require('../src/api');
const { buildEditTask } = require('../src/lightspeed');
const {
  DeliveryError,
  ValidationError,
  NotSupportedError,
} = require('../src/errors');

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
 * Fake MQTT manager that records publishes and lets a test answer `/ls_resp`.
 */
function fakeMqtt({ connected = true, respond } = {}) {
  const handlers = new Map();
  const published = [];
  const mqtt = {
    published,
    handlers,
    isConnected: () => connected,
    on(topic, fn) {
      if (!handlers.has(topic)) handlers.set(topic, new Set());
      handlers.get(topic).add(fn);
    },
    off(topic, fn) {
      const set = handlers.get(topic);
      return set ? set.delete(fn) : false;
    },
    publish(topic, payload) {
      const posted = { topic, payload: JSON.parse(payload) };
      published.push(posted);
      if (typeof respond === 'function') {
        setImmediate(() => respond(posted, (frame) => {
          for (const fn of handlers.get('/ls_resp') || []) fn(JSON.stringify(frame), '/ls_resp');
        }));
      }
      return true;
    },
  };
  return mqtt;
}

function lsResp(requestID, payloadJSON) {
  return { request_id: requestID, payload: payloadJSON, success: true };
}

/** HTTP mock that answers GraphQL with parsed payloads per friendly name. */
function mockHttp({ graphql = {} } = {}) {
  const calls = [];
  return {
    calls,
    async post(url, body, options) {
      calls.push({ url, body, options });
      const text = String(body || '');
      if (url.includes('/api/graphql/')) {
        const friendly = /doc_id=(\d+)/.exec(text);
        const key = friendly ? friendly[1] : 'default';
        const reply = graphql[key] || graphql.default || { data: { ok: true } };
        return { status: 200, data: JSON.stringify(reply) };
      }
      return { status: 200, data: '{}' };
    },
    async get(url) {
      calls.push({ url, method: 'GET' });
      if (url.includes('typeahead')) {
        return {
          status: 200,
          data: JSON.stringify({
            payload: {
              entries: [
                { type: 'user', uid: '100000000000777', text: 'Kalibo Tester', photo: 'https://cdn/x.jpg', path: '/kalibo.tester' },
              ],
            },
          }),
        };
      }
      return { status: 200, data: '' };
    },
    async request(config) {
      calls.push({ url: config.url, config });
      return { status: 200, data: '{}' };
    },
  };
}

function apiWith({ mqtt, http = mockHttp() } = {}) {
  return createAPI(makeSession(), http, silentLogger(), mqtt ? { mqtt, sendTimeoutMs: 500 } : {});
}

// ─── editMessage ─────────────────────────────────────────────────────────────

test('buildEditTask targets the edit_message queue with label 742', () => {
  const task = buildEditTask({ messageID: 'mid.$1', text: 'fixed typo' });
  assert.equal(task.queue_name, 'edit_message');
  assert.equal(task.label, '742');
  assert.deepEqual(JSON.parse(task.payload), { message_id: 'mid.$1', text: 'fixed typo' });
});

test('editMessage resolves only when Facebook acknowledges the edit', async () => {
  const mqtt = fakeMqtt({
    respond: (posted, emit) => emit(lsResp(posted.payload.request_id, '{"edited":true}')),
  });
  const api = apiWith({ mqtt });

  const result = await api.editMessage('  fixed text  ', 'mid.$edit');
  assert.deepEqual(result, { messageID: 'mid.$edit', text: '  fixed text  ', acknowledged: true });
  assert.equal(JSON.parse(mqtt.published[0].payload.payload).tasks[0].label, '742');
});

test('editMessage surfaces a rejection instead of claiming success', async () => {
  const mqtt = fakeMqtt({
    respond: (posted, emit) => emit({
      request_id: posted.payload.request_id,
      payload: JSON.stringify({ errorCode: 1545041, errorMessage: 'stale client' }),
      success: false,
    }),
  });
  const api = apiWith({ mqtt });
  await assert.rejects(
    api.editMessage('nope', 'mid.$x'),
    (err) => err instanceof DeliveryError && err.reason !== 'timeout',
  );
});

test('editMessage needs MQTT and validates its arguments', async () => {
  const offline = apiWith();
  await assert.rejects(offline.editMessage('text', 'mid.$1'), (err) => err instanceof DeliveryError);
  await assert.rejects(offline.editMessage('', 'mid.$1'), (err) => err instanceof ValidationError);
  await assert.rejects(offline.editMessage('text', ''), (err) => err instanceof ValidationError);
});

// ─── reactToMessage shorthand ────────────────────────────────────────────────

test('reactToMessage accepts (messageID, reaction) and only sends thread_fbid when known', async () => {
  const http = mockHttp();
  const api = apiWith({ http });

  await api.reactToMessage('mid.$reaction', '❤');
  const body = decodeURIComponent(String(http.calls[0].body)).replace(/\+/g, ' ');
  assert.match(body, /message_id=mid\.\$reaction/);
  assert.match(body, /reaction=❤/);
  assert.doesNotMatch(body, /thread_fbid=/);

  await api.reactToMessage('mid.$two', '123456', 'LOVE');
  const both = String(http.calls[1].body);
  assert.match(decodeURIComponent(both), /thread_fbid=123456/);
  assert.match(decodeURIComponent(both), /reaction=LOVE/);

  await api.reactToMessage('', 'LIKE').then(
    () => assert.fail('a missing message ID must be rejected'),
    (err) => assert.ok(err instanceof ValidationError),
  );
});

// ─── setBio ──────────────────────────────────────────────────────────────────

test('setBio validates length and type before any request', async () => {
  const api = apiWith();
  await assert.rejects(api.setBio('x'.repeat(102)), /101 characters/);
  await assert.rejects(api.setBio(42), /must be a string/);
});

// ─── setPostReaction / createPost / getUserID ────────────────────────────────

test('setPostReaction requires a numeric post ID', async () => {
  const api = apiWith();
  await assert.rejects(api.setPostReaction('mid.$message', 'LIKE'), /numeric Facebook post ID/);
  await assert.rejects(api.setPostReaction('', 'LIKE'), /numeric Facebook post ID/);
});

test('createPost rejects attachments, invalid audiences and empty text', async () => {
  const api = apiWith();
  await assert.rejects(
    api.createPost({ body: 'hi', attachment: [{ media: 'x' }] }),
    (err) => err instanceof NotSupportedError,
  );
  await assert.rejects(api.createPost({ body: 'hi', baseState: 7 }), /baseState/);
  await assert.rejects(api.createPost({ body: '   ' }), /body or url/);
  await assert.rejects(api.createPost(null), /input must be an object/);
  await assert.rejects(api.createPost({ body: 'hi', groupID: 'not-a-number' }), /groupID must be numeric/);
});

test('getUserID finds a real user ID and rejects empty queries', async () => {
  const api = apiWith();
  const id = await api.getUserID('Kalibo Tester');
  assert.equal(id, '100000000000777');
  await assert.rejects(api.getUserID(''), /non-empty string/);
});

test('the bot-facing capability names are all present', () => {
  const api = apiWith();
  for (const name of [
    'editMessage', 'setBio', 'setPostReaction', 'createPost', 'getUserID', 'reactToMessage',
  ]) {
    assert.equal(typeof api[name], 'function', `${name} must be callable`);
  }
});
