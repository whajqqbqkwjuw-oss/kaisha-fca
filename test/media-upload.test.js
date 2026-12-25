'use strict';

// Upload stage: multipart framing, streaming, retry policy, attachment-ID
// confirmation, progress reporting and temp-file cleanup.
//
// The HTTP client is mocked, but the request body is a real stream that the
// mock consumes, so the multipart bytes and content-length are genuinely
// exercised.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const fx = require('./helpers/media-fixtures');
const { createTempStore } = require('../src/media/cleanup');
const { createMediaPipeline } = require('../src/media');
const {
  createMediaUploader,
  buildMultipartFrame,
  parseUploadResponse,
  extractAttachment,
} = require('../src/media/upload');
const { UploadError } = require('../src/errors');

function silentLogger() {
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  logger.child = () => logger;
  return logger;
}

function makeSession() {
  return {
    data: {
      dtsg: 'test-dtsg',
      fbDtsgAg: 'ag-dtsg',
      userID: '100000000000001',
      siteData: 'site-data',
    },
  };
}

/** A mock HTTP client that drains the request stream like axios would. */
function mockHttpClient(handler) {
  const calls = [];
  return {
    calls,
    async request(config) {
      const chunks = [];
      for await (const chunk of config.data) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const call = { config, body, bytes: body.length, index: calls.length };
      calls.push(call);
      return handler({ ...call, callCount: calls.length });
    },
    async post(url, body, options) {
      calls.push({ url, body, options });
      return handler({ url, body, options, callCount: calls.length });
    },
  };
}

function uploadOk(idField = 'image_id', id = '1234567890') {
  return {
    status: 200,
    data: JSON.stringify({ payload: { metadata: [{ [idField]: id, mimeType: 'image/png' }] } }),
  };
}

async function preparePng(options = {}) {
  const store = createTempStore();
  const httpClient = options.httpClient || mockHttpClient(() => uploadOk());
  const pipeline = createMediaPipeline({
    session: makeSession(),
    httpClient,
    logger: silentLogger(),
    tempStore: store,
    uploadOptions: { retryDelayMs: 1, maxAttempts: options.maxAttempts || 3 },
  });
  const prepared = await pipeline.prepare({ buffer: fx.pngBuffer(8, 8), filename: 'photo.png' });
  return { pipeline, prepared, store, httpClient };
}

test('a successful upload returns the confirmed attachment ID', async () => {
  const { pipeline, prepared, httpClient, store } = await preparePng();
  const result = await pipeline.upload(prepared);

  assert.equal(result.attachmentID, '1234567890');
  assert.equal(result.attachmentType, 'image');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.attempts, 1);
  assert.equal(httpClient.calls.length, 1);

  const call = httpClient.calls[0];
  assert.match(call.config.headers['content-type'], /^multipart\/form-data; boundary=/);
  assert.equal(Number(call.config.headers['content-length']), call.bytes, 'content-length must equal the bytes sent');
  assert.match(call.body.toString('latin1'), /name="upload_1024"; filename="photo\.png"/);
  assert.match(call.body.toString('latin1'), /Content-Type: image\/png/);
  assert.match(call.body.toString('latin1'), /name="fb_dtsg"/);
  assert.match(call.body.toString('latin1'), /--\r\n$|--\r\n$/);
  await store.cleanupAll();
});

test('transient 5xx failures are retried, then succeed', async () => {
  let attempts = 0;
  const httpClient = mockHttpClient(() => {
    attempts += 1;
    if (attempts < 3) return { status: 503, data: 'busy' };
    return uploadOk();
  });
  const { pipeline, prepared, store } = await preparePng({ httpClient });
  const result = await pipeline.upload(prepared);
  assert.equal(result.attempts, 3);
  assert.equal(attempts, 3);
  await store.cleanupAll();
});

test('HTTP 429 is retried', async () => {
  let attempts = 0;
  const httpClient = mockHttpClient(() => {
    attempts += 1;
    return attempts === 1 ? { status: 429, data: 'slow down' } : uploadOk();
  });
  const { pipeline, prepared, store } = await preparePng({ httpClient });
  const result = await pipeline.upload(prepared);
  assert.equal(result.attempts, 2);
  await store.cleanupAll();
});

test('a 4xx rejection is not retried and surfaces the Facebook message', async () => {
  const httpClient = mockHttpClient(() => ({
    status: 400,
    data: JSON.stringify({ error: { message: 'file type not supported' } }),
  }));
  const { pipeline, prepared, store } = await preparePng({ httpClient });

  await assert.rejects(
    pipeline.upload(prepared),
    (err) => {
      assert.ok(err instanceof UploadError);
      assert.equal(err.statusCode, 400);
      assert.match(err.message, /file type not supported/);
      return true;
    },
  );
  assert.equal(httpClient.calls.length, 1, 'a 4xx must not be retried');
  await store.cleanupAll();
});

test('an upload without an attachment ID is a failure, not a success', async () => {
  const httpClient = mockHttpClient(() => ({ status: 200, data: JSON.stringify({ payload: {} }) }));
  const { pipeline, prepared, store } = await preparePng({ httpClient });

  await assert.rejects(
    pipeline.upload(prepared),
    (err) => {
      assert.ok(err instanceof UploadError);
      assert.equal(err.phase, 'confirm');
      assert.match(err.message, /not confirmed/);
      return true;
    },
  );
  assert.equal(httpClient.calls.length, 1, 'an unconfirmed upload is not retried blindly');
  await store.cleanupAll();
});

test('an image upload answered with a video ID is rejected', async () => {
  const httpClient = mockHttpClient(() => uploadOk('video_id', '999'));
  const { pipeline, prepared, store } = await preparePng({ httpClient });
  await assert.rejects(
    pipeline.upload(prepared),
    (err) => err instanceof UploadError && /video ID for a image upload/.test(err.message),
  );
  await store.cleanupAll();
});

test('a non-JSON response is retried to the limit, then fails', async () => {
  const httpClient = mockHttpClient(() => ({ status: 200, data: '<html>nope</html>' }));
  const { pipeline, prepared, store } = await preparePng({ httpClient, maxAttempts: 2 });
  await assert.rejects(pipeline.upload(prepared), (err) => err instanceof UploadError);
  assert.equal(httpClient.calls.length, 2);
  await store.cleanupAll();
});

test('progress is reported monotonically and ends at 100%', async () => {
  const { pipeline, prepared, store } = await preparePng();
  const events = [];
  await pipeline.upload(prepared, { onProgress: (event) => events.push(event) });

  assert.ok(events.length >= 2, 'at least one event per multipart part');
  for (let i = 1; i < events.length; i++) {
    assert.ok(events[i].uploaded > events[i - 1].uploaded, 'uploaded bytes must increase');
  }
  const last = events[events.length - 1];
  assert.equal(last.percent, 100);
  assert.equal(last.uploaded, last.total);
  await store.cleanupAll();
});

test('a throwing progress callback does not break the upload', async () => {
  const { pipeline, prepared, store } = await preparePng();
  const result = await pipeline.upload(prepared, {
    onProgress: () => { throw new Error('consumer bug'); },
  });
  assert.equal(result.attachmentID, '1234567890');
  await store.cleanupAll();
});

test('a streamed source is spooled and its temp file is removed after upload', async () => {
  const { Readable } = require('node:stream');
  const store = createTempStore();
  const httpClient = mockHttpClient(() => uploadOk());
  const pipeline = createMediaPipeline({
    session: makeSession(),
    httpClient,
    logger: silentLogger(),
    tempStore: store,
    uploadOptions: { retryDelayMs: 1 },
  });

  const prepared = await pipeline.prepare({
    stream: Readable.from([fx.pngBuffer(4, 4)]),
    filename: 'streamed.png',
  });
  const spooledPath = prepared.pointer.path;
  assert.ok(spooledPath && fs.existsSync(spooledPath), 'stream should be spooled to disk');

  await pipeline.upload(prepared);
  assert.equal(fs.existsSync(spooledPath), false, 'temp file must be cleaned up after upload');
  await store.cleanupAll();
});

test('a failed upload still releases the temp file', async () => {
  const { Readable } = require('node:stream');
  const httpClient = mockHttpClient(() => ({ status: 400, data: '{}' }));
  const store = createTempStore();
  const pipeline = createMediaPipeline({
    session: makeSession(),
    httpClient,
    logger: silentLogger(),
    tempStore: store,
    uploadOptions: { retryDelayMs: 1 },
  });
  // A stream is always spooled, so there is a temp file to clean up.
  const prepared = await pipeline.prepare({
    stream: Readable.from([fx.pngBuffer(4, 4)]),
    filename: 'spooled.png',
  });
  const filePath = prepared.pointer.path;
  assert.ok(filePath && fs.existsSync(filePath));

  await assert.rejects(pipeline.upload(prepared));
  assert.equal(fs.existsSync(filePath), false);
  await store.cleanupAll();
});

test('uploadMany reports which files were accepted before a failure', async () => {
  let attempts = 0;
  const httpClient = mockHttpClient(() => {
    attempts += 1;
    return attempts === 1 ? uploadOk() : { status: 400, data: JSON.stringify({ error: { message: 'no' } }) };
  });
  const store = createTempStore();
  const pipeline = createMediaPipeline({
    session: makeSession(),
    httpClient,
    logger: silentLogger(),
    tempStore: store,
    uploadOptions: { retryDelayMs: 1 },
  });
  const prepared = await pipeline.prepareMany([
    { buffer: fx.pngBuffer(2, 2), filename: 'one.png' },
    { buffer: fx.pngBuffer(3, 3), filename: 'two.png' },
  ]);

  const result = await pipeline.uploadMany(prepared);
  assert.equal(result.uploaded.length, 1);
  assert.equal(result.failed.filename, 'two.png');
  assert.ok(result.failed.error instanceof UploadError);
  await store.cleanupAll();
});

test('upload without a session is refused with a clear error', async () => {
  const pipeline = createMediaPipeline({ logger: silentLogger() });
  const prepared = await pipeline.prepare({ buffer: fx.pngBuffer(), filename: 'a.png' });
  await assert.rejects(
    pipeline.upload(prepared),
    (err) => err.code === 'MEDIA_NO_SESSION',
  );
  await pipeline.cleanup();
});

// ─── framing helpers ────────────────────────────────────────────────────────

test('multipart framing escapes quotes and newlines in filenames', () => {
  const { preamble, epilogue } = buildMultipartFrame(
    { a: '1' },
    'BOUNDARY',
    'evil"; filename="x\r\n.png',
    'image/png',
  );
  const text = preamble.toString('utf8');
  assert.ok(!text.includes('\r\n.png'), 'CRLF must not survive inside the header');
  assert.match(text, /filename="evil_; filename=_x+_*\.png"/);
  assert.match(epilogue.toString('utf8'), /^--BOUNDARY--\r\n$|^\r\n--BOUNDARY--\r\n$/);
});

test('parseUploadResponse strips the for(;;) prefix and reads newline batches', () => {
  assert.deepEqual(parseUploadResponse('for (;;); {"a":1}'), { a: 1 });
  assert.deepEqual(parseUploadResponse('junk\n{"b":2}\n'), { b: 2 });
  assert.equal(parseUploadResponse('<html>'), null);
  assert.equal(parseUploadResponse(''), null);
});

test('extractAttachment reports the other category when the ID does not match', () => {
  const extracted = extractAttachment({ payload: { metadata: [{ video_id: '5' }] } }, 'image');
  assert.equal(extracted.attachmentID, null);
  assert.equal(extracted.sawOtherCategory, 'video');

  const file = extractAttachment({ payload: { metadata: [{ file_id: '7' }] } }, 'file');
  assert.equal(file.attachmentID, '7');
});

test('the uploader exposes the documented endpoint', () => {
  const uploader = createMediaUploader({ session: makeSession(), httpClient: mockHttpClient(() => uploadOk()), logger: silentLogger() });
  assert.equal(uploader.UPLOAD_URL, 'https://upload.facebook.com/ajax/mercury/upload.php');
});
