'use strict';

// Legacy upload pipeline: response parsing across Facebook's real shapes,
// GIF identifiers, malformed responses and duplicate-upload prevention.
//
// Everything here is mocked — no live Facebook request is made.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  uploadAttachment,
  uploadAttachments,
  parseUploadBody,
  findUploadMetadata,
  extractAttachmentID,
  idKindMatches,
  createUploadCache,
  UPLOAD_URL,
} = require('../src/upload');
const { AttachmentError } = require('../src/errors');

function makeSession() {
  return { data: { dtsg: 'dtsg', fbDtsgAg: 'ag', userID: '1001', siteData: 'lsd' } };
}

function log() {
  return { debug() {}, info() {}, warn() {}, error() {} };
}

/** Mock HTTP client that records requests and returns a queued response. */
function mockHttp(responses) {
  const queue = Array.isArray(responses) ? [...responses] : [responses];
  const calls = [];
  return {
    calls,
    async request(config) {
      // upload.js sends a Buffer; the media pipeline sends a stream. Accept both.
      let body;
      if (Buffer.isBuffer(config.data)) {
        body = config.data;
      } else {
        const chunks = [];
        for await (const chunk of config.data) chunks.push(Buffer.from(chunk));
        body = Buffer.concat(chunks);
      }
      calls.push({ config, body });
      const next = queue.length > 1 ? queue.shift() : queue[0];
      return next;
    },
  };
}

function gifResponse() {
  return {
    status: 200,
    data: 'for (;;); ' + JSON.stringify({
      payload: {
        metadata: [{
          gif_id: '9876543210',
          filename: 'party.gif',
          filetype: 'image/gif',
          src: 'https://scontent.xx.fbcdn.net/party.gif',
        }],
      },
    }),
  };
}

test('a GIF upload returns the gif_id as a confirmed attachment', async () => {
  const http = mockHttp(gifResponse());
  const result = await uploadAttachment(
    { data: Buffer.from('GIF89a....'), filename: 'party.gif' },
    makeSession(), http, log(), { cache: null },
  );

  assert.equal(result.attachmentID, '9876543210');
  assert.equal(result.idField, 'gif_id');
  assert.equal(result.idKind, 'image');
  assert.equal(result.attachmentType, 'image');
  assert.equal(result.mimeType, 'image/gif');
  assert.equal(result.filetype, 'image/gif');
  assert.equal(http.calls.length, 1);
  assert.equal(http.calls[0].config.url, UPLOAD_URL);
});

test('every documented identifier field is recognised', async () => {
  const cases = [
    ['image_id', 'image', 'photo.jpg', 'image/jpeg'],
    ['video_id', 'video', 'clip.mp4', 'video/mp4'],
    ['audio_id', 'audio', 'note.mp3', 'audio/mpeg'],
    ['file_id', 'file', 'doc.pdf', 'application/pdf'],
    ['attachment_id', 'file', 'doc.pdf', 'application/pdf'],
    ['gif_id', 'image', 'anim.gif', 'image/gif'],
  ];

  for (const [field, kind, filename, mimeType] of cases) {
    const http = mockHttp({
      status: 200,
      data: JSON.stringify({ payload: { metadata: [{ [field]: '42' }] } }),
    });
    const result = await uploadAttachment(
      { data: Buffer.from('bytes'), filename },
      makeSession(), http, log(), { cache: null },
    );
    assert.equal(result.attachmentID, '42', `${field} should yield an attachment ID`);
    assert.equal(result.idField, field);
    assert.equal(result.idKind, kind);
    assert.equal(result.attachmentType, kind === 'file' ? 'file' : kind);
  }
});

test('metadata as an object and as an attachments array are both read', () => {
  const asObject = parseUploadBody(JSON.stringify({ payload: { metadata: { image_id: '1' } } })).parsed;
  assert.equal(extractAttachmentID(findUploadMetadata(asObject)).attachmentID, '1');

  const asAttachments = parseUploadBody(JSON.stringify({ payload: { attachments: [{ video_id: '2' }] } })).parsed;
  assert.equal(extractAttachmentID(findUploadMetadata(asAttachments)).attachmentID, '2');

  const empty = parseUploadBody(JSON.stringify({ payload: {} })).parsed;
  assert.equal(findUploadMetadata(empty), null);
});

test('a response with no identifier fails instead of returning null', async () => {
  const http = mockHttp({
    status: 200,
    data: JSON.stringify({ payload: { metadata: [{ filename: 'x.gif', filetype: 'image/gif' }] } }),
  });

  await assert.rejects(
    uploadAttachment({ data: Buffer.from('x'), filename: 'x.gif' }, makeSession(), http, log(), { cache: null }),
    (err) => {
      assert.ok(err instanceof AttachmentError);
      assert.equal(err.stage, 'confirm');
      assert.match(err.message, /no attachment ID/);
      assert.match(err.message, /gif_id/);
      assert.match(err.message, /filename/);
      return true;
    },
  );
});

test('a wrong-category identifier is rejected', async () => {
  const http = mockHttp({
    status: 200,
    data: JSON.stringify({ payload: { metadata: [{ video_id: '77' }] } }),
  });

  await assert.rejects(
    uploadAttachment({ data: Buffer.from('png'), filename: 'photo.png' }, makeSession(), http, log(), { cache: null }),
    (err) => {
      assert.ok(err instanceof AttachmentError);
      assert.match(err.message, /video ID/);
      assert.match(err.message, /image upload/);
      return true;
    },
  );
});

test('idKindMatches treats file IDs as compatible and mixed media as not', () => {
  assert.equal(idKindMatches('image', 'image'), true);
  assert.equal(idKindMatches('image', 'video'), false);
  assert.equal(idKindMatches('file', 'image'), true);
  assert.equal(idKindMatches('audio', 'file'), true);
});

test('malformed JSON is reported as a parse failure', async () => {
  const http = mockHttp({ status: 200, data: '<html>nope</html>' });
  await assert.rejects(
    uploadAttachment({ data: Buffer.from('x'), filename: 'a.png' }, makeSession(), http, log(), { cache: null }),
    (err) => err instanceof AttachmentError && err.stage === 'parse',
  );
});

test('an HTTP error carries the status and Facebook message', async () => {
  const http = mockHttp({ status: 500, data: JSON.stringify({ error: { message: 'internal error' } }) });
  await assert.rejects(
    uploadAttachment({ data: Buffer.from('x'), filename: 'a.png' }, makeSession(), http, log(), { cache: null }),
    (err) => {
      assert.ok(err instanceof AttachmentError);
      assert.equal(err.statusCode, 500);
      assert.match(err.message, /internal error/);
      return true;
    },
  );
});

test('a 200 response carrying an application error is not success', async () => {
  const http = mockHttp({ status: 200, data: JSON.stringify({ error: 1357004 }) });
  await assert.rejects(
    uploadAttachment({ data: Buffer.from('x'), filename: 'a.png' }, makeSession(), http, log(), { cache: null }),
    (err) => err instanceof AttachmentError && err.stage === 'request',
  );
});

test('missing session token and empty files are rejected before any request', async () => {
  const http = mockHttp(gifResponse());

  await assert.rejects(
    uploadAttachment({ data: Buffer.from('x'), filename: 'a.png' }, { data: {} }, http, log(), { cache: null }),
    (err) => err instanceof AttachmentError && /fb_dtsg/.test(err.message),
  );
  await assert.rejects(
    uploadAttachment({ data: Buffer.alloc(0), filename: 'a.png' }, makeSession(), http, log(), { cache: null }),
    (err) => err instanceof AttachmentError && /empty/.test(err.message),
  );
  await assert.rejects(
    uploadAttachment({ data: Buffer.from('x') }, makeSession(), http, log(), { cache: null }),
    (err) => err instanceof AttachmentError && /filename/.test(err.message),
  );
  assert.equal(http.calls.length, 0);
});

test('repeated uploads of identical bytes reuse the confirmed ID', async () => {
  const http = mockHttp(gifResponse());
  const cache = createUploadCache({ ttlMs: 60_000 });
  const source = { data: Buffer.from('same-bytes'), filename: 'party.gif' };

  const first = await uploadAttachment(source, makeSession(), http, log(), { cache });
  const second = await uploadAttachment(source, makeSession(), http, log(), { cache });

  assert.equal(http.calls.length, 1, 'the second upload must not hit the network');
  assert.equal(second.attachmentID, first.attachmentID);
  assert.equal(second.deduplicated, true);
  assert.equal(first.deduplicated, undefined);
});

test('concurrent uploads of the same file coalesce into one request', async () => {
  const http = mockHttp(gifResponse());
  const cache = createUploadCache();
  const source = { data: Buffer.from('concurrent'), filename: 'party.gif' };

  const results = await Promise.all([
    uploadAttachment(source, makeSession(), http, log(), { cache }),
    uploadAttachment(source, makeSession(), http, log(), { cache }),
    uploadAttachment(source, makeSession(), http, log(), { cache }),
  ]);

  assert.equal(http.calls.length, 1);
  assert.deepEqual(results.map((r) => r.attachmentID), ['9876543210', '9876543210', '9876543210']);
});

test('the cache expires and different content uploads again', async () => {
  const http = mockHttp(gifResponse());
  const cache = createUploadCache({ ttlMs: 1 });
  await uploadAttachment({ data: Buffer.from('a'), filename: 'party.gif' }, makeSession(), http, log(), { cache });
  await new Promise((resolve) => setTimeout(resolve, 5));
  await uploadAttachment({ data: Buffer.from('a'), filename: 'party.gif' }, makeSession(), http, log(), { cache });
  await uploadAttachment({ data: Buffer.from('b'), filename: 'party.gif' }, makeSession(), http, log(), { cache });
  assert.equal(http.calls.length, 3);
  cache.clear();
  assert.equal(cache.size(), 0);
});

test('uploadAttachments uploads sequentially and preserves order', async () => {
  const http = mockHttp({
    status: 200,
    data: JSON.stringify({ payload: { metadata: [{ image_id: '1' }] } }),
  });
  const results = await uploadAttachments([
    { data: Buffer.from('one'), filename: 'one.png' },
    { data: Buffer.from('two'), filename: 'two.png' },
  ], makeSession(), http, log());

  assert.equal(results.length, 2);
  assert.equal(http.calls.length, 2);
  assert.equal(results[0].filename, 'one.png');
});
