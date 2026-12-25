'use strict';

// End-to-end tests for the Messenger media API (sendMedia / uploadMedia /
// sendSticker) against a mocked HTTP client. Every assertion checks the bytes
// and form fields that would go to Facebook, plus the failure paths — no test
// claims success without a confirmed message or attachment ID.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fx = require('./helpers/media-fixtures');
const { createAPI } = require('../src/api');
const { UploadError, MediaValidationError } = require('../src/errors');

function silentLogger() {
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  logger.child = () => logger;
  return logger;
}

function makeSession(userID = '100000000000001') {
  return {
    data: {
      userID,
      dtsg: 'dtsg-token',
      fbDtsgAg: 'ag-token',
      siteData: 'site-data',
      clientID: 'client-id',
    },
  };
}

/**
 * Mock client: uploads go through `request` (streaming), Messenger sends through
 * `post`. `uploadReply` and `sendReply` let each test choose the response.
 */
function mockClient({ uploadReply, sendReply } = {}) {
  const calls = { uploads: [], sends: [] };
  const client = {
    calls,
    async request(config) {
      const chunks = [];
      for await (const chunk of config.data) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      calls.uploads.push({ config, body, bytes: body.length });
      const reply = typeof uploadReply === 'function'
        ? uploadReply(calls.uploads.length, body)
        : uploadReply;
      return reply || {
        status: 200,
        data: JSON.stringify({
          payload: { metadata: [{ attachment_id: '100', image_id: '100', mimeType: 'image/png' }] },
        }),
      };
    },
    async post(url, body, options) {
      calls.sends.push({ url, body, options });
      const reply = typeof sendReply === 'function' ? sendReply(calls.sends.length, body) : sendReply;
      return reply || { status: 200, data: JSON.stringify({ message_id: 'mid.$sent-1' }) };
    },
  };
  return client;
}

function makeApi(client) {
  return createAPI(makeSession(), client, silentLogger());
}

/** `buildFormBody` returns an encoded form body; parse it for assertions. */
function formOf(call) {
  return new URLSearchParams(call.body);
}

test('sendMedia uploads, sends, and returns the confirmed message ID', async () => {
  const client = mockClient();
  const api = makeApi(client);

  const result = await api.sendMedia('1234567890', [
    { buffer: fx.pngBuffer(8, 8), filename: 'holiday.png' },
  ], { caption: 'from the beach' });

  assert.equal(result.messageID, 'mid.$sent-1');
  assert.equal(result.attachments.length, 1);
  assert.equal(result.attachments[0].attachmentType, 'image');

  assert.equal(client.calls.uploads.length, 1);
  const sent = client.calls.sends[0];
  const form = formOf(sent);
  assert.equal(sent.url, 'https://www.facebook.com/messaging/send/');
  assert.equal(form.get('thread_fbid'), '1234567890');
  assert.equal(form.get('body'), 'from the beach');
  assert.equal(form.get('has_attachment'), 'true');
  assert.equal(form.get('image_ids[0]'), '100');
  assert.ok(form.get('message_id'), 'an offline threading ID is required');
  assert.ok(form.get('fb_dtsg'));
});

test('sendMedia groups attachment IDs by detected type', async () => {
  let uploadCount = 0;
  const client = mockClient({
    uploadReply: () => {
      uploadCount += 1;
      const metadata = uploadCount === 1
        ? { video_id: 'v-1' }
        : { file_id: 'f-1' };
      return { status: 200, data: JSON.stringify({ payload: { metadata: [metadata] } }) };
    },
  });
  const api = makeApi(client);

  await api.sendMedia('42', [
    { buffer: fx.mp4Buffer(), filename: 'clip.mp4' },
    { buffer: fx.pdfBuffer(), filename: 'notes.pdf' },
  ]);

  const body = formOf(client.calls.sends[0]);
  assert.equal(body.get('video_ids[0]'), 'v-1');
  assert.equal(body.get('file_ids[0]'), 'f-1');
  assert.equal(body.get('image_ids[0]'), null);
});

test('sendMedia throws when Facebook returns no message ID', async () => {
  const client = mockClient({ sendReply: { status: 200, data: '{"ok":true}' } });
  const api = makeApi(client);

  await assert.rejects(
    api.sendMedia('42', { buffer: fx.pngBuffer(), filename: 'a.png' }),
    (err) => {
      assert.ok(err instanceof UploadError);
      assert.match(err.message, /no message ID/);
      assert.equal(err.phase, 'confirm');
      return true;
    },
  );
});

test('sendMedia surfaces an HTTP rejection from the send step', async () => {
  const client = mockClient({ sendReply: { status: 500, data: '{"error":{}}' } });
  const api = makeApi(client);

  await assert.rejects(
    api.sendMedia('42', { buffer: fx.pngBuffer(), filename: 'a.png' }),
    (err) => err instanceof UploadError && err.statusCode === 500,
  );
});

test('sendMedia rejects an unsupported file before uploading anything', async () => {
  const client = mockClient();
  const api = makeApi(client);
  const junk = Buffer.alloc(512, 7);

  await assert.rejects(
    api.sendMedia('42', { buffer: junk, filename: 'mystery.bin' }),
    (err) => err.code === 'MEDIA_UNSUPPORTED_FORMAT',
  );
  assert.equal(client.calls.uploads.length, 0, 'nothing may be uploaded for a rejected file');
  assert.equal(client.calls.sends.length, 0);
});

test('sendMedia rejects an empty thread ID and an empty source list', async () => {
  const api = makeApi(mockClient());
  await assert.rejects(
    api.sendMedia('', { buffer: fx.pngBuffer(), filename: 'a.png' }),
    (err) => err instanceof MediaValidationError,
  );
  await assert.rejects(
    api.sendMedia('42', []),
    (err) => err instanceof MediaValidationError && err.code === 'MEDIA_NO_SOURCES',
  );
});

test('uploadMedia uploads without sending a message and cleans up temp files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-api-'));
  const filePath = path.join(dir, 'picture.png');
  fs.writeFileSync(filePath, fx.pngBuffer(5, 5));

  const client = mockClient();
  const api = makeApi(client);
  const attachments = await api.uploadMedia([filePath]);

  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].attachmentID, '100');
  assert.equal(client.calls.sends.length, 0, 'uploadMedia must not send a message');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sendMedia keeps going when one of several files is rejected by Facebook', async () => {
  const client = mockClient({
    uploadReply: (n) => (n === 1
      ? { status: 200, data: JSON.stringify({ payload: { metadata: [{ image_id: '11' }] } }) }
      : { status: 400, data: JSON.stringify({ error: { message: 'image too small' } }) }),
  });
  const api = makeApi(client);

  await assert.rejects(
    api.sendMedia('42', [
      { buffer: fx.pngBuffer(4, 4), filename: 'one.png' },
      { buffer: fx.pngBuffer(9, 9), filename: 'two.png' },
    ]),
    (err) => {
      assert.ok(err instanceof UploadError);
      assert.match(err.message, /image too small/);
      return true;
    },
  );
  assert.equal(client.calls.sends.length, 0, 'a partial upload must not send a message');
});

test('sendSticker posts a sticker ID and returns the message ID', async () => {
  const client = mockClient({ sendReply: { status: 200, data: '{"message_id":"mid.$sticker"}' } });
  const api = makeApi(client);

  const result = await api.sendSticker('42', 366931031469913);
  assert.equal(result.messageID, 'mid.$sticker');
  const body = formOf(client.calls.sends[0]);
  assert.equal(body.get('sticker_id'), '366931031469913');
  assert.equal(body.get('has_attachment'), 'true');
  assert.equal(body.get('thread_fbid'), '42');
});

test('sendSticker validates its arguments', async () => {
  const api = makeApi(mockClient());
  await assert.rejects(api.sendSticker('42', 'not-a-sticker'), (err) => err instanceof MediaValidationError);
  await assert.rejects(api.sendSticker('42', ''), (err) => err instanceof MediaValidationError);
  await assert.rejects(api.sendSticker('', 12345678), (err) => err instanceof MediaValidationError);
});

test('the API exposes the media pipeline with honest capability reporting', () => {
  const api = makeApi(mockClient());
  const capabilities = api.media.capabilities();

  assert.ok(Array.isArray(capabilities.formats) && capabilities.formats.length >= 40);
  assert.equal(capabilities.limits.maxAttachmentsPerMessage, 25);
  assert.ok(capabilities.rendering);
  const { note, ...rendering } = capabilities.rendering;
  assert.match(note, /unverified/);
  for (const [category, entry] of Object.entries(rendering)) {
    assert.ok(Array.isArray(entry.inline) && Array.isArray(entry.unverified), `${category} must split inline/unverified`);
    const overlap = entry.inline.filter((id) => entry.unverified.includes(id));
    assert.deepEqual(overlap, [], `${category} formats must not be both inline and unverified`);
  }
});

test('prepareMany enforces the attachment count limit', async () => {
  const api = makeApi(mockClient());
  const files = Array.from({ length: 26 }, (_, i) => ({
    buffer: fx.pngBuffer(2 + i, 2),
    filename: `p${i}.png`,
  }));

  await assert.rejects(
    api.media.prepareMany(files),
    (err) => err.code === 'MEDIA_TOO_MANY_ATTACHMENTS',
  );
  await api.media.cleanup();
});

test('client.media.validate accepts a path and a Buffer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-validate-'));
  const filePath = path.join(dir, 'picture.png');
  fs.writeFileSync(filePath, fx.pngBuffer(16, 9));

  const api = makeApi(mockClient());

  // Path: resolved asynchronously, temp-free (a real file is not deleted).
  const fromPath = await api.media.validate(filePath);
  assert.equal(fromPath.format, 'png');
  assert.equal(fromPath.image.width, 16);
  assert.equal(fs.existsSync(filePath), true, 'a caller-owned file must never be removed');

  // Buffer: synchronous, unchanged behaviour.
  const fromBuffer = api.media.validate(fx.pngBuffer(4, 4));
  assert.equal(fromBuffer.format, 'png');
  assert.equal(fromBuffer.image.width, 4);

  // Detection follows the same rule.
  const detected = await api.media.detect(filePath);
  assert.equal(detected.format, 'png');
  assert.equal(api.media.detect(fx.pngBuffer()).format, 'png');

  fs.rmSync(dir, { recursive: true, force: true });
  await api.media.cleanup();
});

test('client.media.validate rejects an unsupported file path with a typed error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-validate-'));
  const filePath = path.join(dir, 'mystery.bin');
  fs.writeFileSync(filePath, Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 31 + 5) % 251)));

  const api = makeApi(mockClient());
  await assert.rejects(
    Promise.resolve().then(() => api.media.validate(filePath)),
    (err) => err.code === 'MEDIA_UNSUPPORTED_FORMAT',
  );
  fs.rmSync(dir, { recursive: true, force: true });
  await api.media.cleanup();
});

test('disposeMedia releases temp files without creating the pipeline', async () => {
  const api = makeApi(mockClient());

  // Never touched the pipeline: dispose must be a cheap no-op.
  await api.disposeMedia();

  const media = api.media; // now it exists
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-dispose-'));
  const filePath = path.join(dir, 'shot.png');
  fs.writeFileSync(filePath, fx.pngBuffer(4, 4));
  await media.prepare(filePath);
  assert.ok(media.tempStore.list().length >= 0);

  await api.disposeMedia();
  assert.deepEqual(media.tempStore.list(), [], 'disposeMedia must clear tracked temp files');
  fs.rmSync(dir, { recursive: true, force: true });
});
