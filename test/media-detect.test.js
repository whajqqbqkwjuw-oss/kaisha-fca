'use strict';

// Media detection and inspection: the pipeline must identify formats from the
// bytes, report truncation honestly, and read real structure (dimensions,
// duration) from the container headers.

const test = require('node:test');
const assert = require('node:assert/strict');

const fx = require('./helpers/media-fixtures');
const { sniff, matchesDeclaredType } = require('../src/media/detect');
const { inspectImage } = require('../src/media/image');
const { inspectVideo } = require('../src/media/video');
const { inspectAudio } = require('../src/media/audio');
const mime = require('../src/media/mime');

const SIGNATURE_CASES = [
  ['png', fx.pngBuffer(4, 4), 'image/png'],
  ['jpeg', fx.jpegBuffer(8, 8), 'image/jpeg'],
  ['gif', fx.gifBuffer(4, 4), 'image/gif'],
  ['bmp', fx.bmpBuffer(4, 4), 'image/bmp'],
  ['webp', fx.webpBuffer(4, 4), 'image/webp'],
  ['tiff', fx.tiffBuffer(4, 4), 'image/tiff'],
  ['ico', fx.icoBuffer(16, 16), 'image/x-icon'],
  ['mp4', fx.mp4Buffer(), 'video/mp4'],
  ['mov', fx.mp4Buffer({ brand: 'qt  ', compatible: ['qt  '] }), 'video/quicktime'],
  ['webm', fx.webmBuffer(), 'video/webm'],
  ['mkv', fx.webmBuffer({ docType: 'matroska' }), 'video/x-matroska'],
  ['avi', fx.aviBuffer(), 'video/x-msvideo'],
  ['ts', fx.tsBuffer(), 'video/mp2t'],
  ['mpeg', fx.mpegBuffer(), 'video/mpeg'],
  ['wav', fx.wavBuffer(), 'audio/wav'],
  ['mp3', fx.mp3Buffer({ seconds: 1 }), 'audio/mpeg'],
  ['flac', fx.flacBuffer(), 'audio/flac'],
  ['ogg', fx.oggVorbisBuffer(), 'audio/ogg'],
  ['opus', fx.oggOpusBuffer(), 'audio/opus'],
  ['aac', fx.aacBuffer({ seconds: 1 }), 'audio/aac'],
  ['amr', fx.amrBuffer(), 'audio/amr'],
  ['aiff', fx.aiffBuffer(), 'audio/aiff'],
  ['wma', fx.asfBuffer(), 'audio/x-ms-wma'],
  ['pdf', fx.pdfBuffer(), 'application/pdf'],
  ['docx', fx.docxBuffer(), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xlsx', fx.xlsxBuffer(), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['pptx', fx.pptxBuffer(), 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['zip', fx.zipBuffer({ 'readme.txt': 'hi' }), 'application/zip'],
  ['doc', fx.ole2Buffer('WordDocument'), 'application/msword'],
  ['xls', fx.ole2Buffer('Workbook'), 'application/vnd.ms-excel'],
  ['ppt', fx.ole2Buffer('PowerPoint Document'), 'application/vnd.ms-powerpoint'],
  ['rar', fx.rarBuffer(), 'application/vnd.rar'],
  ['7z', fx.sevenZBuffer(), 'application/x-7z-compressed'],
  ['json', fx.jsonBuffer(), 'application/json'],
  ['csv', fx.csvBuffer(), 'text/csv'],
  ['txt', fx.txtBuffer(), 'text/plain'],
];

for (const [name, buffer, expectedMime] of SIGNATURE_CASES) {
  test(`detects ${name} from its bytes as ${expectedMime}`, () => {
    const result = sniff(buffer, { filename: `sample.${name}` });
    const mimes = result.format ? [result.mimeType] : result.candidates.map((id) => mime.FORMATS[id].mime);
    assert.ok(mimes.includes(expectedMime), `expected ${expectedMime}, got ${mimes.join('/') || 'nothing'}`);
    assert.equal(result.complete, true, 'fixture should be structurally complete');
  });
}

test('a ZIP renamed to .jpg is still detected as a ZIP', () => {
  const disguised = fx.zipBuffer({ 'payload.txt': 'not a photo' });
  const result = sniff(disguised, { filename: 'holiday.jpg' });
  assert.equal(result.format, 'zip');
  assert.equal(result.mimeType, 'application/zip');
});

test('ambiguous ISO-BMFF brands are reported as candidates, not guessed', () => {
  const threegp = fx.mp4Buffer({ brand: '3gp4', compatible: ['3gp4', 'isom'] });
  const result = sniff(threegp);
  assert.equal(result.format, null);
  assert.deepEqual(result.candidates.sort(), ['3gp', 'mp4']);
});

test('ASF is reported as an ambiguous wmv/wma container', () => {
  const asf = Buffer.concat([
    Buffer.from([0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11]),
    Buffer.alloc(64),
  ]);
  const result = sniff(asf);
  assert.equal(result.format, null);
  assert.deepEqual(result.candidates.sort(), ['wma', 'wmv']);
});

test('truncated PNG is detected but reported incomplete', () => {
  const result = sniff(fx.pngBuffer(4, 4, { truncated: true }), { filename: 'x.png' });
  assert.equal(result.format, 'png');
  assert.equal(result.complete, false);
  assert.match(result.completenessIssue, /IEND/);
});

test('truncated JPEG (no EOI) and GIF (no trailer) are reported incomplete', () => {
  assert.equal(sniff(fx.jpegBuffer(8, 8, { eoi: false })).complete, false);
  assert.equal(sniff(fx.gifBuffer(4, 4, { trailer: false })).complete, false);
});

test('truncated PDF (no %%EOF) and ZIP (no central directory) are reported incomplete', () => {
  const pdf = sniff(fx.pdfBuffer({ eof: false }));
  assert.equal(pdf.format, 'pdf');
  assert.equal(pdf.complete, false);

  const zip = fx.zipBuffer({ 'a.txt': 'x' });
  const truncatedZip = zip.subarray(0, zip.length - 30);
  const result = sniff(truncatedZip);
  assert.equal(result.complete, false);
  assert.match(result.completenessIssue, /central directory/);
});

test('an MP4 without a moov box is reported incomplete', () => {
  const result = sniff(fx.mp4Buffer({ withMoov: false }));
  assert.equal(result.complete, false);
  assert.match(result.completenessIssue, /moov/);
});

test('an empty buffer is not detected', () => {
  const result = sniff(Buffer.alloc(0));
  assert.equal(result.detected, false);
  assert.equal(result.completenessIssue, 'empty file');
});

test('binary junk is not detected as a supported format', () => {
  const junk = Buffer.from(Array.from({ length: 256 }, (_, i) => (i * 37 + 11) % 256));
  const result = sniff(junk);
  assert.equal(result.detected, false);
});

test('matchesDeclaredType accepts a correct declaration and rejects a wrong one', () => {
  const png = sniff(fx.pngBuffer());
  assert.equal(matchesDeclaredType(png, 'image/png').matches, true);
  const wrong = matchesDeclaredType(png, 'video/mp4');
  assert.equal(wrong.matches, false);
  assert.match(wrong.reason, /declared mp4/);
});

test('matchesDeclaredType tolerates shared signature families', () => {
  const docx = sniff(fx.docxBuffer());
  assert.equal(matchesDeclaredType(docx, 'application/zip').matches, true);
  const heic = sniff(fx.mp4Buffer({ brand: 'heic', compatible: ['heic', 'mif1'] }));
  assert.equal(matchesDeclaredType(heic, 'image/heic').matches, true);
});

// ─── structural inspectors ──────────────────────────────────────────────────

test('image inspector reads dimensions, alpha and animation', () => {
  const png = inspectImage(fx.pngBuffer(30, 20), { format: 'png' });
  assert.deepEqual({ w: png.width, h: png.height }, { w: 30, h: 20 });
  assert.equal(png.hasAlpha, false);

  const rgba = inspectImage(fx.pngBuffer(5, 7, { alpha: true }), { format: 'png' });
  assert.equal(rgba.hasAlpha, true);
  assert.equal(rgba.width, 5);

  const animated = inspectImage(fx.pngBuffer(6, 6, { animated: true }), { format: 'png' });
  assert.equal(animated.animated, true);
  assert.equal(animated.frames, 2);

  const jpeg = inspectImage(fx.jpegBuffer(1024, 768), { format: 'jpeg' });
  assert.deepEqual({ w: jpeg.width, h: jpeg.height }, { w: 1024, h: 768 });

  const gif = inspectImage(fx.gifBuffer(12, 9, { frames: 3 }), { format: 'gif' });
  assert.deepEqual({ w: gif.width, h: gif.height, frames: gif.frames }, { w: 12, h: 9, frames: 3 });

  const bmp = inspectImage(fx.bmpBuffer(7, 11), { format: 'bmp' });
  assert.deepEqual({ w: bmp.width, h: bmp.height }, { w: 7, h: 11 });

  const webp = inspectImage(fx.webpBuffer(13, 17), { format: 'webp' });
  assert.deepEqual({ w: webp.width, h: webp.height }, { w: 13, h: 17 });

  const tiff = inspectImage(fx.tiffBuffer(21, 34), { format: 'tiff' });
  assert.deepEqual({ w: tiff.width, h: tiff.height }, { w: 21, h: 34 });

  const ico = inspectImage(fx.icoBuffer(48, 48), { format: 'ico' });
  assert.deepEqual({ w: ico.width, h: ico.height }, { w: 48, h: 48 });
});

test('video inspector reads dimensions, duration, tracks and codecs', () => {
  const mp4 = inspectVideo(fx.mp4Buffer({ width: 640, height: 480, seconds: 3 }), { format: 'mp4' });
  assert.deepEqual({ w: mp4.width, h: mp4.height, ms: mp4.durationMs, tracks: mp4.tracks }, { w: 640, h: 480, ms: 3000, tracks: 2 });
  assert.equal(mp4.videoCodec, 'h264');
  assert.equal(mp4.audioCodec, 'aac');

  const webm = inspectVideo(fx.webmBuffer({ width: 320, height: 240, seconds: 1.5 }), { format: 'webm' });
  assert.deepEqual({ w: webm.width, h: webm.height, ms: webm.durationMs }, { w: 320, h: 240, ms: 1500 });

  const avi = inspectVideo(fx.aviBuffer({ width: 320, height: 240 }), { format: 'avi' });
  assert.deepEqual({ w: avi.width, h: avi.height }, { w: 320, h: 240 });
});

test('audio inspector reads duration and sample rate across containers', () => {
  assert.equal(inspectAudio(fx.wavBuffer({ seconds: 2, sampleRate: 16000 }), { format: 'wav' }).durationMs, 2000);
  assert.equal(inspectAudio(fx.wavBuffer({ sampleRate: 16000 }), { format: 'wav' }).sampleRate, 16000);

  const mp3 = inspectAudio(fx.mp3Buffer({ seconds: 2 }), { format: 'mp3' });
  assert.equal(Math.round(mp3.durationMs / 100) * 100, 2000);
  assert.equal(mp3.sampleRate, 44100);

  assert.equal(inspectAudio(fx.flacBuffer({ seconds: 3 }), { format: 'flac' }).durationMs, 3000);
  assert.equal(inspectAudio(fx.oggVorbisBuffer({ seconds: 4 }), { format: 'ogg' }).durationMs, 4000);
  assert.equal(inspectAudio(fx.oggOpusBuffer({ seconds: 2 }), { format: 'opus' }).durationMs, 2000);
  assert.equal(inspectAudio(fx.m4aBuffer({ seconds: 3 }), { format: 'm4a' }).durationMs, 3000);
  assert.equal(inspectAudio(fx.amrBuffer({ seconds: 1 }), { format: 'amr' }).durationMs, 1000);
  assert.equal(inspectAudio(fx.aiffBuffer({ seconds: 1 }), { format: 'aiff' }).durationMs, 1000);
  assert.equal(inspectAudio(fx.asfBuffer({ seconds: 2 }), { format: 'wma' }).durationMs, 2000);
});

test('the format registry lists the same formats detection can recognise', () => {
  const listed = mime.listFormats();
  assert.ok(listed.length >= 40);
  for (const def of listed) {
    assert.ok(def.extensions.length > 0, `${def.format} must map to at least one extension`);
    assert.equal(mime.formatForMimeType(def.mime).format, def.format, `${def.mime} must resolve to ${def.format}`);
  }
});
