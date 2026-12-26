'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { findUploadMetadata, extractAttachmentID } = require('../src/upload');

test('unwraps index-keyed upload metadata', () => {
  const metadata = findUploadMetadata({ payload: { metadata: { 0: { gif_id: 123 } } } });
  assert.deepEqual(extractAttachmentID(metadata), {
    attachmentID: '123',
    idField: 'gif_id',
    idKind: 'image',
  });
});

test('keeps array and flat metadata shapes working', () => {
  assert.deepEqual(findUploadMetadata({ payload: { metadata: [{ file_id: 1 }] } }), { file_id: 1 });
  assert.deepEqual(findUploadMetadata({ payload: { metadata: { video_id: 2 } } }), { video_id: 2 });
});

test('returns null for unusable metadata', () => {
  assert.equal(findUploadMetadata({ payload: { metadata: { 0: null } } }), null);
  assert.equal(findUploadMetadata({ payload: { metadata: 'x' } }), null);
  assert.equal(findUploadMetadata({ payload: {} }), null);
});
