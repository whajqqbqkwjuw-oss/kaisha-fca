'use strict';

// Relay GraphQL client: response parsing (single JSON, NDJSON, `for(;;);`
// prefix), error surfacing, provider-variable merging and the stale-token
// retry. All assertions are about behaviour a caller actually depends on.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createRelayClient,
  parseResponse,
  parseRelayProviders,
  assertNoErrors,
  looksEmpty,
  collectNodes,
  findByKey,
  feedbackID,
  commentFeedbackID,
  storyID,
  attributionID,
  getGUID,
  RELAY_PROVIDERS,
  OPERATIONS,
  GRAPHQL_URL,
} = require('../src/graphql');
const { GraphQLRequestError, ValidationError } = require('../src/errors');

function makeSession() {
  return { data: { userID: '100000000000001', dtsg: 'old-dtsg', siteData: 'old-lsd' } };
}

function silentLogger() {
  return { debug() {}, warn() {}, error() {} };
}

test('parseResponse handles a single JSON document', () => {
  assert.deepEqual(parseResponse('{"data":{"ok":true}}'), [{ data: { ok: true } }]);
});

test('parseResponse strips the for(;;); prefix', () => {
  assert.deepEqual(parseResponse('for (;;); {"data":{"a":1}}'), [{ data: { a: 1 } }]);
});

test('parseResponse reads newline-delimited documents', () => {
  const body = '{"data":{"a":1}}\n{"label":"x","path":["p"]}\n';
  assert.deepEqual(parseResponse(body), [{ data: { a: 1 } }, { label: 'x', path: ['p'] }]);
});

test('parseResponse rejects an unparsable body', () => {
  assert.throws(() => parseResponse('<html>login</html>'), (err) => (
    err instanceof GraphQLRequestError && /not GraphQL JSON/.test(err.message)
  ));
});

test('parseResponse returns an empty array for an empty body', () => {
  assert.deepEqual(parseResponse(''), []);
  assert.deepEqual(parseResponse('   '), []);
});

test('looksEmpty recognises throttled/empty payloads', () => {
  assert.equal(looksEmpty([{}]), true);
  assert.equal(looksEmpty([{ data: {} }]), false);
  assert.equal(looksEmpty([{ errors: [] }]), false);
});

test('assertNoErrors ignores warnings but fails on real errors', () => {
  assertNoErrors([{ errors: [{ severity: 'WARNING', message: 'meh' }] }]);

  assert.throws(
    () => assertNoErrors([{ errors: [{ message: 'boom' }] }], { operation: 'Op' }),
    (err) => err instanceof GraphQLRequestError && err.message === 'boom' && err.operation === 'Op',
  );
});

test('assertNoErrors converts the not-logged-in marker', () => {
  assert.throws(() => assertNoErrors([{ error: 1357001 }]), /not logged in/);
});

test('assertNoErrors can tolerate field_type_no_match errors when asked', () => {
  const docs = [{ errors: [{ message: 'field_type_no_match on Foo' }] }];
  assert.throws(() => assertNoErrors(docs));
  let warned = 0;
  assertNoErrors(docs, { tolerateFieldErrors: true, warn: () => { warned += 1; } });
  assert.equal(warned, 1);
});

test('collectNodes and findByKey walk the whole document', () => {
  const doc = { data: { a: [{ node: { id: '1' } }, { node: { id: '2' } }], deep: { message: { text: 'hi' } } } };
  assert.deepEqual(collectNodes(doc, (n) => n.node && n.node.id).map((n) => n.node.id), ['1', '2']);
  assert.deepEqual(findByKey(doc, 'message'), { text: 'hi' });
  assert.equal(findByKey(doc, 'nope'), undefined);
});

test('ID helpers encode what Facebook expects', () => {
  assert.equal(Buffer.from(feedbackID('123'), 'base64').toString(), 'feedback:123');
  assert.equal(Buffer.from(commentFeedbackID('123', '9'), 'base64').toString(), 'comment:123_9');
  assert.equal(storyID('555', '777'), '777_555');
  assert.equal(storyID('777_555', '777'), '777_555', 'a full story ID must not be prefixed twice');
  assert.match(attributionID('CometGroupDiscussionRoot.react'), /^CometGroupDiscussionRoot\.react,comet\.group,via_cold_start,\d+,\d+,2361831622,,$/);
  assert.match(getGUID(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('parseRelayProviders extracts __relay_internal__pv__ values from HTML', () => {
  const html = '{"__relay_internal__pv__Arelayprovider":true,"__relay_internal__pv__Brelayprovider":42,'
    + '"__relay_internal__pv__Crelayprovider":"AUTO_TRANSLATE","other":1}';
  assert.deepEqual(parseRelayProviders(html), {
    '__relay_internal__pv__Arelayprovider': true,
    '__relay_internal__pv__Brelayprovider': 42,
    '__relay_internal__pv__Crelayprovider': 'AUTO_TRANSLATE',
  });
});

test('the operation table only contains verified doc IDs', () => {
  for (const [name, entry] of Object.entries(OPERATIONS)) {
    assert.ok(typeof entry.friendlyName === 'string' && entry.friendlyName.length > 0, `${name} needs a friendly name`);
    assert.match(entry.docID, /^\d{15,20}$/, `${name} needs a real doc ID`);
  }
  assert.equal(Object.keys(RELAY_PROVIDERS).length >= 35, true);
});

test('post() sends the documented form fields and merges providers', async () => {
  const session = makeSession();
  const calls = [];
  const httpClient = {
    async get() { return { data: '' }; },
    async post(url, body, options) {
      calls.push({ url, body, options });
      return { status: 200, data: '{"data":{"ok":true}}' };
    },
  };
  const relay = createRelayClient({ session, httpClient, logger: silentLogger() });

  await relay.post('groupInfo', { groupID: '42' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, GRAPHQL_URL);
  const form = new URLSearchParams(calls[0].body);
  assert.equal(form.get('doc_id'), OPERATIONS.groupInfo.docID);
  assert.equal(form.get('fb_api_req_friendly_name'), 'CometGroupRootQuery');
  assert.equal(form.get('fb_api_caller_class'), 'RelayModern');
  assert.equal(form.get('server_timestamps'), 'true');
  assert.equal(form.get('lsd'), 'old-lsd');
  const variables = JSON.parse(form.get('variables'));
  assert.equal(variables.groupID, '42');
  assert.equal(variables.__relay_internal__pv__CometUFISingleLineUFIrelayprovider, true);
  assert.equal(calls[0].options.headers['x-fb-friendly-name'], 'CometGroupRootQuery');
});

test('post() rejects an unknown operation name', async () => {
  const relay = createRelayClient({ session: makeSession(), httpClient: {}, logger: silentLogger() });
  await assert.rejects(relay.post('nope', {}), (err) => err instanceof ValidationError);
});

test('request() refuses an operation without a doc ID instead of guessing', async () => {
  const relay = createRelayClient({ session: makeSession(), httpClient: {}, logger: silentLogger() });
  await assert.rejects(
    relay.request('SomeGuessableQuery', null, {}),
    (err) => err instanceof GraphQLRequestError && /No verified doc_id/.test(err.message),
  );
});

test('post() surfaces a non-200 status', async () => {
  const relay = createRelayClient({
    session: makeSession(),
    httpClient: { post: async () => ({ status: 500, data: 'oops' }), get: async () => ({ data: '' }) },
    logger: silentLogger(),
  });
  await assert.rejects(
    relay.post('groupInfo', { groupID: '1' }),
    (err) => err instanceof GraphQLRequestError && err.statusCode === 500,
  );
});

test('an empty payload triggers one token refresh and a single retry', async () => {
  const session = makeSession();
  const posts = [];
  let gets = 0;
  const httpClient = {
    async get() {
      gets += 1;
      return {
        data: ',"DTSGInitialData",[],{"token":"fresh-dtsg"},'
          + '"LSD",[],{"token":"fresh-lsd"},'
          + '"__relay_internal__pv__NewFlagrelayprovider":true,',
      };
    },
    async post(url, body) {
      posts.push(body);
      return { status: 200, data: posts.length === 1 ? '{}' : '{"data":{"ok":true}}' };
    },
  };
  const relay = createRelayClient({ session, httpClient, logger: silentLogger() });

  const documents = await relay.post('groupInfo', { groupID: '1' });
  assert.deepEqual(documents, [{ data: { ok: true } }]);
  assert.equal(gets, 1);
  assert.equal(posts.length, 2);

  const refreshed = new URLSearchParams(posts[1]);
  assert.equal(refreshed.get('lsd'), 'fresh-lsd');
  assert.equal(JSON.parse(refreshed.get('variables')).__relay_internal__pv__NewFlagrelayprovider, true);
  assert.equal(session.data.dtsg, 'fresh-dtsg');
  assert.equal(session.data.siteData, 'fresh-lsd');
});

test('a second empty payload is an error, not a success', async () => {
  let gets = 0;
  const relay = createRelayClient({
    session: makeSession(),
    httpClient: {
      async get() { gets += 1; return { data: '' }; },
      async post() { return { status: 200, data: '{}' }; },
    },
    logger: silentLogger(),
  });

  await assert.rejects(
    relay.post('groupInfo', { groupID: '1' }),
    (err) => err instanceof GraphQLRequestError && /empty payload/.test(err.message),
  );
  assert.equal(gets, 1, 'exactly one refresh attempt');
  assert.equal(relay.looksEmpty([{}]), true);
});
