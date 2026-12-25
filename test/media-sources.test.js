'use strict';

// Source resolution: local paths, buffers, streams and http(s) URLs all become
// one uniform pointer, large inputs are spooled to disk, byte caps are enforced
// while streaming, and temporary files are always removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');

const fx = require('./helpers/media-fixtures');
const { createTempStore } = require('../src/media/cleanup');
const { resolveSource } = require('../src/media/sources');
const { MediaValidationError, MediaError } = require('../src/errors');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-test-'));
}

function withServer(handler, run) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address();
      try {
        await run(`http://127.0.0.1:${port}`);
        resolve();
      } catch (err) {
        reject(err);
      } finally {
        server.close();
      }
    });
  });
}

test('a local path resolves with its real size and basename', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'photo.png');
  const png = fx.pngBuffer(8, 8);
  fs.writeFileSync(file, png);

  const store = createTempStore({ directory: dir });
  const pointer = await resolveSource(file, { store });
  assert.equal(pointer.filename, 'photo.png');
  assert.equal(pointer.size, png.length);
  assert.equal(pointer.path, path.resolve(file));
  assert.deepEqual(await pointer.readAll(), png);
  assert.equal(pointer.owned, false, 'a caller-supplied file is not owned by the pipeline');
  await pointer.cleanup();
  assert.equal(fs.existsSync(file), true, 'cleanup must never delete a caller-owned file');
  await store.cleanupAll();
});

test('releasing an untracked path never deletes the file', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'keep-me.png');
  fs.writeFileSync(file, fx.pngBuffer());
  const store = createTempStore({ directory: dir });
  store.release(file);
  assert.equal(fs.existsSync(file), true);
  await store.cleanupAll();
  assert.equal(fs.existsSync(file), true, 'cleanupAll must only touch tracked files');
});

test('a missing path fails with MEDIA_SOURCE_NOT_FOUND', async () => {
  const store = createTempStore();
  await assert.rejects(
    resolveSource(path.join(os.tmpdir(), 'definitely-not-here-kaisha.png'), { store }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_SOURCE_NOT_FOUND',
  );
  await store.cleanupAll();
});

test('an empty file is rejected before any upload work happens', async () => {
  const dir = makeTempDir();
  const file = path.join(dir, 'empty.png');
  fs.writeFileSync(file, '');
  const store = createTempStore({ directory: dir });
  await assert.rejects(
    resolveSource(file, { store }),
    (err) => err instanceof MediaValidationError && err.code === 'MEDIA_EMPTY',
  );
  await store.cleanupAll();
});

test('a small buffer stays in memory; a large one is spooled to disk', async () => {
  const store = createTempStore();
  const small = await resolveSource(fx.pngBuffer(), { store, limits: { memoryThreshold: 1024 } });
  assert.equal(small.path, null);
  assert.ok(Buffer.isBuffer(small.buffer));

  const large = await resolveSource(Buffer.alloc(2048, 1), { store, limits: { memoryThreshold: 1024 } });
  assert.ok(large.path, 'the large buffer should be written to a file');
  assert.ok(fs.existsSync(large.path));

  await large.cleanup();
  assert.equal(fs.existsSync(large.path), false);
  await store.cleanupAll();
});

test('a stream is spooled to disk and its size is enforced', async () => {
  const store = createTempStore();
  const png = fx.pngBuffer(6, 6);
  const pointer = await resolveSource(Readable.from([png]), { store });
  assert.ok(pointer.path);
  assert.equal(pointer.size, png.length);
  assert.deepEqual(await pointer.readAll(), png);

  await assert.rejects(
    resolveSource(Readable.from([Buffer.alloc(4096, 7)]), { store, limits: { maxBytes: 1024 } }),
    (err) => err instanceof MediaValidationError && err.code === 'MEDIA_TOO_LARGE',
  );
  await store.cleanupAll();
});

test('an http URL is downloaded and its content-type used as the MIME type', async () => {
  const png = fx.pngBuffer(9, 9);
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
    res.end(png);
  }, async (origin) => {
    const store = createTempStore();
    const pointer = await resolveSource(`${origin}/picture.png`, { store });
    assert.equal(pointer.filename, 'picture.png');
    assert.equal(pointer.mimeType, 'image/png');
    assert.deepEqual(await pointer.readAll(), png);
    await store.cleanupAll();
  });
});

test('a redirecting URL is followed up to the limit', async () => {
  const png = fx.pngBuffer(3, 3);
  await withServer((req, res) => {
    if (req.url === '/start') {
      res.writeHead(302, { location: '/final' });
      res.end();
      return;
    }
    if (req.url === '/final') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(png);
      return;
    }
    res.writeHead(404);
    res.end();
  }, async (origin) => {
    const store = createTempStore();
    const pointer = await resolveSource(`${origin}/start`, { store });
    assert.equal(pointer.size, png.length);
    await store.cleanupAll();
  });
});

test('an http error status fails the download with MEDIA_URL_HTTP', async () => {
  await withServer((req, res) => {
    res.writeHead(404);
    res.end('missing');
  }, async (origin) => {
    const store = createTempStore();
    await assert.rejects(
      resolveSource(`${origin}/nope.png`, { store }),
      (err) => err instanceof MediaError && err.code === 'MEDIA_URL_HTTP',
    );
    await store.cleanupAll();
  });
});

test('a remote file larger than the limit is refused before downloading it', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-length': 10 * 1024 * 1024 });
    res.end(Buffer.alloc(1024));
  }, async (origin) => {
    const store = createTempStore();
    await assert.rejects(
      resolveSource(`${origin}/huge.bin`, { store, limits: { maxBytes: 1024 } }),
      (err) => err instanceof MediaValidationError && err.code === 'MEDIA_TOO_LARGE',
    );
    await store.cleanupAll();
  });
});

test('non-http schemes and embedded credentials are refused', async () => {
  const store = createTempStore();
  await assert.rejects(
    resolveSource('ftp://example.com/file.png', { store }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_URL_SCHEME',
  );
  await assert.rejects(
    resolveSource('https://user:pass@example.com/file.png', { store }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_URL_CREDENTIALS',
  );
  await store.cleanupAll();
});

test('a failing stream cleans up its spool file', async () => {
  const store = createTempStore();
  const failing = new Readable({
    read() {
      this.destroy(new Error('disk exploded'));
    },
  });
  await assert.rejects(
    resolveSource(failing, { store }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_SOURCE_STREAM',
  );
  assert.deepEqual(store.list(), []);
  await store.cleanupAll();
});

test('the object form passes filename and MIME overrides through', async () => {
  const store = createTempStore();
  const pointer = await resolveSource(
    { buffer: fx.pngBuffer(), filename: 'renamed.png', mimeType: 'image/png' },
    { store },
  );
  assert.equal(pointer.filename, 'renamed.png');
  assert.equal(pointer.mimeType, 'image/png');
  await store.cleanupAll();
});

test('an unsupported input type is rejected clearly', async () => {
  const store = createTempStore();
  await assert.rejects(
    resolveSource(42, { store }),
    (err) => err instanceof TypeError && /path, URL, Buffer/.test(err.message),
  );
  await store.cleanupAll();
});
