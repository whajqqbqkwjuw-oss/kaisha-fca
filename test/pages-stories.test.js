'use strict';

// Pages and Stories are capability objects, not fake APIs: they must report
// exactly what is unsupported, explain why, and throw a typed error if asked to
// perform one. They must never return a success-shaped value.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createPagesAPI, UNSUPPORTED: PAGES } = require('../src/pages');
const { createStoriesAPI, UNSUPPORTED: STORIES } = require('../src/stories');
const { createAPI } = require('../src/api');
const { NotSupportedError, ValidationError } = require('../src/errors');

test('pages availability reports "not supported" with every operation listed', () => {
  const pages = createPagesAPI();
  const availability = pages.availability();

  assert.equal(availability.supported, false);
  assert.match(availability.reason, /page-scoped access token/);
  assert.deepEqual(availability.operations.sort(), Object.keys(PAGES).sort());
  assert.match(availability.graphAPI, /Graph API/);
});

test('every page operation documents a reason and points at the Graph API', () => {
  const pages = createPagesAPI();
  for (const operation of Object.keys(PAGES)) {
    assert.throws(
      () => pages.unsupported(operation),
      (err) => {
        assert.ok(err instanceof NotSupportedError);
        assert.equal(err.operation, operation);
        assert.equal(err.code, 'FB_NOT_SUPPORTED');
        assert.ok(err.reason.length > 20, `${operation} needs a real reason`);
        assert.ok(err.alternatives.length > 0, `${operation} must point at a supported route`);
        return true;
      },
    );
  }
});

test('the requested page operations are all covered by the unsupported table', () => {
  for (const operation of [
    'getManagedPages', 'getPageInfo', 'updatePageInfo', 'publishPagePost',
    'uploadPageMedia', 'getPagePosts', 'getPageInsights', 'moderatePageComments',
    'getPageNotifications',
  ]) {
    assert.ok(operation in PAGES, `${operation} must be documented`);
  }
});

test('pages reject an unknown operation name', () => {
  assert.throws(() => createPagesAPI().unsupported('makeMeASandwich'), (err) => err instanceof ValidationError);
});

test('stories availability reports "not supported" and the media caveat', () => {
  const stories = createStoriesAPI();
  const availability = stories.availability();

  assert.equal(availability.supported, false);
  assert.match(availability.reason, /doc_ids? (is|are) not verified/);
  assert.deepEqual(availability.operations.sort(), Object.keys(STORIES).sort());
  assert.match(availability.mediaSupport, /media pipeline/);
});

test('every story operation explains the gap and never claims success', () => {
  const stories = createStoriesAPI();
  for (const operation of Object.keys(STORIES)) {
    assert.throws(
      () => stories.unsupported(operation),
      (err) => err instanceof NotSupportedError && err.operation === operation && err.reason.length > 15,
    );
  }
});

test('the requested story operations are all covered by the unsupported table', () => {
  for (const operation of [
    'publishPhotoStory', 'publishVideoStory', 'getStories', 'getStoryDetails',
    'reactToStory', 'replyToStory', 'deleteOwnStory', 'getStoryInsights',
  ]) {
    assert.ok(operation in STORIES, `${operation} must be documented`);
  }
});

test('the client exposes groups, pages and stories', () => {
  const session = { data: { userID: '1', dtsg: 'd', fbDtsgAg: 'a', siteData: 's', clientID: 'c' } };
  const api = createAPI(session, {
    get: async () => ({ data: '' }),
    post: async () => ({ status: 200, data: '{"data":{}}' }),
  }, { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } });

  assert.equal(typeof api.groups.info, 'function');
  assert.equal(typeof api.groups.createPost, 'function');
  assert.equal(api.pages.availability().supported, false);
  assert.equal(api.stories.availability().supported, false);

  // The capability objects must not pretend to have methods that publish.
  assert.equal(Object.keys(api.pages).includes('publishPagePost'), false);
  assert.equal(Object.keys(api.stories).includes('publishPhotoStory'), false);
});
