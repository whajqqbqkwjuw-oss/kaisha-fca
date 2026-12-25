'use strict';

// Conversion is opt-in only. These tests prove that (a) nothing is converted
// implicitly, (b) a missing converter produces a clear error instead of a fake
// success, and (c) a converter's output is verified before it is trusted.
//
// A stand-in ffmpeg script keeps the suite deterministic; one test also uses a
// real ImageMagick binary when the environment provides one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const fx = require('./helpers/media-fixtures');
const { createTempStore } = require('../src/media/cleanup');
const {
  convertBuffer,
  findConverter,
  conversionSupport,
  resetConverterCache,
} = require('../src/media/conversion');
const { UnsupportedFormatError, MediaError, MediaValidationError } = require('../src/errors');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kaisha-conv-'));
}

/**
 * Writes a stand-in ffmpeg that pretends to convert: it copies `FAKE_SOURCE` to
 * the output path, or misbehaves according to `FAKE_MODE`.
 */
function writeFakeConverter(dir, sourceBuffer) {
  const sourcePath = path.join(dir, 'fake-source.bin');
  fs.writeFileSync(sourcePath, sourceBuffer);

  const scriptPath = path.join(dir, 'ffmpeg');
  fs.writeFileSync(scriptPath, [
    '#!/bin/sh',
    'if [ "$1" = "-version" ]; then echo "ffmpeg version fake"; exit 0; fi',
    'out=""',
    'for a in "$@"; do out="$a"; done',
    'case "$FAKE_MODE" in',
    '  junk) printf "definitely not a media file" > "$out" ;;',
    '  fail) echo "encoder exploded" >&2; exit 3 ;;',
    '  big) head -c 4096 /dev/zero > "$out" ;;',
    '  *) cp "$FAKE_SOURCE" "$out" ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });

  process.env.FAKE_SOURCE = sourcePath;
  return scriptPath;
}

function resetEnv() {
  delete process.env.FAKE_MODE;
  delete process.env.FAKE_SOURCE;
}

test('a source already in the target format is returned untouched', async () => {
  const store = createTempStore();
  const png = fx.pngBuffer(6, 6);
  const result = await convertBuffer(png, { to: 'png', store });
  assert.equal(result.buffer, png, 'the same buffer instance must come back');
  assert.equal(result.from, 'png');
  assert.equal(result.converter, undefined);
  await store.cleanupAll();
});

test('an unknown conversion target is refused', async () => {
  const store = createTempStore();
  await assert.rejects(
    convertBuffer(fx.pngBuffer(), { to: 'not-a-format', store }),
    (err) => err instanceof UnsupportedFormatError && /Unknown conversion target/.test(err.message),
  );
  await store.cleanupAll();
});

test('an empty input is refused', async () => {
  const store = createTempStore();
  await assert.rejects(
    convertBuffer(Buffer.alloc(0), { to: 'png', store }),
    (err) => err instanceof MediaValidationError && err.code === 'MEDIA_EMPTY',
  );
  await store.cleanupAll();
});

test('a verified converter output is accepted and its temp files removed', async () => {
  const dir = makeTempDir();
  const store = createTempStore({ directory: dir });
  const gif = fx.gifBuffer(10, 10);
  const script = writeFakeConverter(dir, gif);

  const result = await convertBuffer(fx.jpegBuffer(10, 10), {
    to: 'gif',
    store,
    ffmpegPath: script,
  });

  assert.equal(result.to, 'gif');
  assert.equal(result.from, 'jpeg');
  assert.equal(result.converter, 'ffmpeg');
  assert.equal(result.outputSize, gif.length);
  assert.deepEqual(result.buffer, gif);
  assert.deepEqual(store.list(), [], 'conversion temp files must be released');
  resetEnv();
  await store.cleanupAll();
});

test('a converter that writes the wrong format is rejected', async () => {
  const dir = makeTempDir();
  const store = createTempStore({ directory: dir });
  const script = writeFakeConverter(dir, Buffer.alloc(16));
  process.env.FAKE_MODE = 'junk';

  await assert.rejects(
    convertBuffer(fx.jpegBuffer(10, 10), { to: 'gif', store, ffmpegPath: script }),
    (err) => err instanceof MediaError && err.code === 'MEDIA_CONVERSION_MISMATCH',
  );
  assert.deepEqual(store.list(), []);
  resetEnv();
  await store.cleanupAll();
});

test('a converter that fails is reported with its stderr', async () => {
  const dir = makeTempDir();
  const store = createTempStore({ directory: dir });
  const script = writeFakeConverter(dir, Buffer.alloc(16));
  process.env.FAKE_MODE = 'fail';

  await assert.rejects(
    convertBuffer(fx.jpegBuffer(10, 10), { to: 'gif', store, ffmpegPath: script }),
    (err) => {
      assert.equal(err.code, 'MEDIA_CONVERSION_FAILED');
      assert.match(err.message, /encoder exploded/);
      return true;
    },
  );
  resetEnv();
  await store.cleanupAll();
});

test('a converter output above the size guard is rejected', async () => {
  const dir = makeTempDir();
  const store = createTempStore({ directory: dir });
  const script = writeFakeConverter(dir, Buffer.alloc(16));
  process.env.FAKE_MODE = 'big';

  await assert.rejects(
    convertBuffer(fx.jpegBuffer(10, 10), { to: 'gif', store, ffmpegPath: script, maxBytes: 1024 }),
    (err) => err instanceof MediaValidationError && err.code === 'MEDIA_TOO_LARGE',
  );
  resetEnv();
  await store.cleanupAll();
});

test('a missing converter names the tool instead of pretending to convert', async () => {
  const store = createTempStore();
  const support = conversionSupport();
  if (support.available) {
    // The environment has a real converter; the "missing" path cannot be
    // exercised faithfully, so assert the honest capability report instead.
    assert.ok(support.tool && support.targets.length > 0);
    await store.cleanupAll();
    return;
  }
  await assert.rejects(
    convertBuffer(fx.jpegBuffer(), { to: 'png', store }),
    (err) => err instanceof UnsupportedFormatError && /requires ffmpeg or ImageMagick/.test(err.message),
  );
  await store.cleanupAll();
});

test('ImageMagick is not presented as able to convert audio or video', async (t) => {
  const dir = makeTempDir();
  const script = writeFakeConverter(dir, Buffer.alloc(16));
  // A stand-in declared as ImageMagick: `findConverter` reports it as such only
  // when it was discovered by name, so check the real support instead.
  resetConverterCache();
  const support = conversionSupport();
  if (support.tool === 'ffmpeg') {
    t.skip('ffmpeg is installed here, so the ImageMagick limitation does not apply');
    resetEnv();
    return;
  }
  if (!support.available) {
    await assert.rejects(
      convertBuffer(fx.mp4Buffer(), { to: 'webm', store: createTempStore() }),
      (err) => err instanceof UnsupportedFormatError,
    );
    resetEnv();
    return;
  }
  await assert.rejects(
    convertBuffer(fx.mp4Buffer(), { to: 'webm', store: createTempStore() }),
    (err) => err instanceof UnsupportedFormatError && /can only convert images/.test(err.message),
  );
  resetEnv();
  fs.rmSync(script, { force: true });
});

test('a real ImageMagick binary converts a real PNG to JPEG', async (t) => {
  resetConverterCache();
  const support = conversionSupport();
  if (!support.available) {
    t.skip('no converter installed in this environment');
    return;
  }

  const dir = makeTempDir();
  const sourcePath = path.join(dir, 'source.png');
  const made = spawnSync(support.path, ['-size', '32x24', 'xc:steelblue', sourcePath], { timeout: 20000 });
  if (made.status !== 0 || !fs.existsSync(sourcePath)) {
    t.skip('this ImageMagick build cannot create test images');
    return;
  }

  const store = createTempStore({ directory: dir });
  const png = fs.readFileSync(sourcePath);
  const result = await convertBuffer(png, { to: 'jpeg', store });

  assert.equal(result.to, 'jpeg');
  assert.equal(result.from, 'png');
  assert.equal(result.mimeType, 'image/jpeg');
  assert.ok(result.outputSize > 0);
  assert.equal(result.buffer[0], 0xff);
  assert.equal(result.buffer[1], 0xd8);
  assert.deepEqual(store.list(), []);
  await store.cleanupAll();
});

test('findConverter honours an explicit path and caches the result', () => {
  const dir = makeTempDir();
  const script = writeFakeConverter(dir, Buffer.alloc(4));
  resetConverterCache();

  const first = findConverter({ ffmpegPath: script });
  assert.deepEqual(first, { tool: 'ffmpeg', path: script });
  assert.equal(findConverter({ ffmpegPath: script }), first, 'lookups must be cached');

  const missing = findConverter({ ffmpegPath: path.join(dir, 'nope') });
  assert.equal(missing, null);
  resetConverterCache();
  resetEnv();
});
