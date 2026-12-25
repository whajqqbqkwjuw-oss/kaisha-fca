'use strict';

// Validation stage: size limits, empty files, MIME/extension mismatches,
// truncation, category mismatches and unsupported formats must all fail with
// typed errors — never with a silent pass.

const test = require('node:test');
const assert = require('node:assert/strict');

const fx = require('./helpers/media-fixtures');
const { validateMedia, DEFAULT_LIMITS, formatBytes } = require('../src/media/validate');
const {
  UnsupportedFormatError,
  MediaValidationError,
} = require('../src/errors');

test('a valid PNG passes and reports its real category and size', () => {
  const buffer = fx.pngBuffer(10, 10);
  const result = validateMedia(buffer, { filename: 'photo.png', mimeType: 'image/png' });
  assert.equal(result.format, 'png');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.category, 'image');
  assert.equal(result.size, buffer.length);
  assert.equal(result.image.width, 10);
  assert.deepEqual(result.warnings, []);
});

test('an empty file is rejected with MEDIA_EMPTY', () => {
  assert.throws(
    () => validateMedia(Buffer.alloc(0), { filename: 'empty.png' }),
    (err) => {
      assert.ok(err instanceof MediaValidationError);
      assert.equal(err.reason, undefined); // field/reason live on code
      assert.equal(err.code, 'MEDIA_EMPTY');
      assert.equal(err.field, 'size');
      return true;
    },
  );
});

test('a file above the category limit is rejected with MEDIA_TOO_LARGE', () => {
  const png = fx.pngBuffer(4, 4);
  assert.throws(
    () => validateMedia(png, { filename: 'big.png', limits: { maxBytes: { image: 100 } } }),
    (err) => {
      assert.ok(err instanceof MediaValidationError);
      assert.equal(err.code, 'MEDIA_TOO_LARGE');
      assert.match(err.message, /limit for image uploads/);
      return true;
    },
  );
});

test('the default limits are the documented 25 MiB per attachment', () => {
  assert.equal(DEFAULT_LIMITS.maxBytes.image, 25 * 1024 * 1024);
  assert.equal(DEFAULT_LIMITS.maxAttachmentsPerMessage, 25);
  assert.equal(formatBytes(25 * 1024 * 1024), '25.0 MiB');
});

test('a MIME mismatch is rejected by default and warned about when allowed', () => {
  const zip = fx.zipBuffer({ 'a.txt': 'x' });
  assert.throws(
    () => validateMedia(zip, { filename: 'a.jpg', mimeType: 'image/jpeg' }),
    (err) => {
      assert.ok(err instanceof MediaValidationError);
      assert.equal(err.code, 'MEDIA_MIME_MISMATCH');
      assert.equal(err.declared, 'image/jpeg');
      assert.equal(err.detected, 'application/zip');
      return true;
    },
  );

  const tolerant = validateMedia(zip, {
    filename: 'a.jpg',
    mimeType: 'image/jpeg',
    allowMimeMismatch: true,
    allowExtensionMismatch: true,
  });
  assert.equal(tolerant.mimeType, 'application/zip');
  assert.equal(tolerant.warnings.length, 2);
});

test('an extension mismatch is rejected with MEDIA_EXTENSION_MISMATCH', () => {
  const png = fx.pngBuffer();
  assert.throws(
    () => validateMedia(png, { filename: 'picture.gif' }),
    (err) => {
      assert.ok(err instanceof MediaValidationError);
      assert.equal(err.code, 'MEDIA_EXTENSION_MISMATCH');
      return true;
    },
  );
});

test('a truncated file is rejected with MEDIA_TRUNCATED', () => {
  assert.throws(
    () => validateMedia(fx.pngBuffer(4, 4, { truncated: true }), { filename: 'x.png' }),
    (err) => {
      assert.equal(err.code, 'MEDIA_TRUNCATED');
      assert.match(err.message, /IEND/);
      return true;
    },
  );

  assert.throws(
    () => validateMedia(fx.pdfBuffer({ eof: false }), { filename: 'x.pdf' }),
    (err) => err.code === 'MEDIA_TRUNCATED',
  );
});

test('an unknown signature is rejected with UnsupportedFormatError', () => {
  const junk = Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 53 + 7) % 251));
  assert.throws(
    () => validateMedia(junk, { filename: 'mystery.bin' }),
    (err) => {
      assert.ok(err instanceof UnsupportedFormatError);
      assert.equal(err.code, 'MEDIA_UNSUPPORTED_FORMAT');
      assert.ok(Array.isArray(err.supported) && err.supported.length > 0);
      return true;
    },
  );
});

test('a category mismatch is rejected with MEDIA_CATEGORY_MISMATCH', () => {
  assert.throws(
    () => validateMedia(fx.pngBuffer(), { filename: 'a.png', category: 'video' }),
    (err) => {
      assert.equal(err.code, 'MEDIA_CATEGORY_MISMATCH');
      return true;
    },
  );
});

test('a corrupt image (no readable dimensions) is rejected with MEDIA_CORRUPT', () => {
  // PNG signature + IHDR chunk type, but a zero-width IHDR payload.
  const broken = Buffer.from(fx.pngBuffer(4, 4));
  broken.writeUInt32BE(0, 16);
  assert.throws(
    () => validateMedia(broken, { filename: 'broken.png' }),
    (err) => {
      assert.equal(err.code, 'MEDIA_CORRUPT');
      return true;
    },
  );
});

test('every listed category accepts its own formats', () => {
  const samples = [
    ['a.png', fx.pngBuffer(), 'image'],
    ['a.mp4', fx.mp4Buffer(), 'video'],
    ['a.mp3', fx.mp3Buffer({ seconds: 1 }), 'audio'],
    ['a.pdf', fx.pdfBuffer(), 'document'],
    ['a.zip', fx.zipBuffer({ 'a': 'b' }), 'archive'],
    ['a.txt', fx.txtBuffer(), 'text'],
  ];
  for (const [filename, buffer, category] of samples) {
    const result = validateMedia(buffer, { filename });
    assert.equal(result.category, category, `${filename} should be ${category}`);
  }
});

test('the detected type wins for ambiguous containers when declared', () => {
  const threegp = fx.mp4Buffer({ brand: '3gp4', compatible: ['3gp4', 'isom'] });
  const result = validateMedia(threegp, { filename: 'clip.3gp', mimeType: 'video/3gpp' });
  assert.equal(result.format, '3gp');

  const m4v = fx.mp4Buffer({ brand: 'M4V ', compatible: ['M4V ', 'isom'] });
  assert.equal(validateMedia(m4v, { filename: 'clip.m4v' }).format, 'm4v');

  const wmv = fx.asfBuffer({ video: true });
  assert.equal(validateMedia(wmv, { filename: 'clip.wmv' }).format, 'wmv');
});

test('an ambiguous container without a declaration resolves to the first candidate and warns', () => {
  const asf = Buffer.concat([
    Buffer.from([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]),
    Buffer.alloc(128),
  ]);
  const result = validateMedia(asf, {});
  assert.ok(['wmv', 'wma'].includes(result.format));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /ambiguous/);
});

test('a non-Buffer input is rejected rather than coerced', () => {
  assert.throws(
    () => validateMedia('not a buffer', {}),
    (err) => err instanceof MediaValidationError && err.code === 'MEDIA_NOT_A_BUFFER',
  );
});
