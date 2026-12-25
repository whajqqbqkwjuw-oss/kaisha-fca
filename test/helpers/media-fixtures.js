'use strict';

/**
 * Byte-level fixtures for the media pipeline tests.
 *
 * Every builder writes a real container structure (headers, box sizes, chunk
 * lengths, CRCs) so the parsers are exercised on the same shapes they meet in
 * production. Files are deliberately minimal — a PNG has one 1×1 IDAT, a WAV
 * has silence, an MP4 has the boxes a real file needs for its metadata — they
 * are not photo- or video-quality samples, and that is stated here so nobody
 * mistakes them for media assets.
 *
 * `truncate()` helpers produce the broken variants (interrupted download,
 * missing trailer) that validation must reject.
 */

// ─── CRC32 (PNG/ZIP) ────────────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// ─── PNG ────────────────────────────────────────────────────────────────────

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, crc]);
}

function pngBuffer(width = 2, height = 2, { alpha = false, animated = false, truncated = false } = {}) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = alpha ? 6 : 2; // colour type: RGBA or RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  // One scanline per row: filter byte + RGB(A) pixels. Stored uncompressed via
  // zlib 'level 0' so the fixture stays dependency-free yet is a valid zlib stream.
  const zlib = require('node:zlib');
  const bytesPerPixel = alpha ? 4 : 3;
  const raw = Buffer.alloc(height * (1 + width * bytesPerPixel));
  let offset = 0;
  for (let y = 0; y < height; y++) {
    raw[offset++] = 0; // filter type: none
    for (let x = 0; x < width; x++) {
      raw[offset++] = (x * 20) % 256;
      raw[offset++] = (y * 20) % 256;
      raw[offset++] = 128;
      if (alpha) raw[offset++] = 255;
    }
  }
  const idatData = zlib.deflateSync(raw, { level: 0 });

  const chunks = [
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idatData),
  ];
  if (animated) {
    const actl = Buffer.alloc(8);
    actl.writeUInt32BE(2, 0); // 2 frames
    actl.writeUInt32BE(0, 4); // loop forever
    chunks.splice(1, 0, pngChunk('acTL', actl));
  }
  if (alpha) chunks.splice(1, 0, pngChunk('tRNS', Buffer.alloc(0)));
  if (!truncated) chunks.push(pngChunk('IEND', Buffer.alloc(0)));

  return Buffer.concat([signature, ...chunks]);
}

// ─── JPEG ───────────────────────────────────────────────────────────────────

function jpegBuffer(width = 8, height = 8, { eoi = true } = {}) {
  const parts = [];
  parts.push(Buffer.from([0xff, 0xd8])); // SOI

  // APP0 JFIF
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  parts.push(app0);

  // DQT (one table, all ones)
  const dqt = Buffer.alloc(69);
  dqt[0] = 0xff; dqt[1] = 0xdb; dqt.writeUInt16BE(67, 2); dqt[4] = 0x00;
  for (let i = 5; i < dqt.length; i++) dqt[i] = 1;
  parts.push(dqt);

  // SOF0
  const sof = Buffer.alloc(2 + 2 + 15);
  sof[0] = 0xff; sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);   // length
  sof[4] = 8;                 // precision
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;                 // components
  sof[10] = 1; sof[11] = 0x22; sof[12] = 0;
  sof[13] = 2; sof[14] = 0x11; sof[15] = 1;
  sof[16] = 3; sof[17] = 0x11; sof[18] = 1;
  parts.push(sof);

  // DHT (minimal DC table)
  const dht = Buffer.from([0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  parts.push(dht);

  // SOS + one MCU of zeros
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00]);
  parts.push(sos);
  parts.push(Buffer.alloc(16));

  if (eoi) parts.push(Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

// ─── GIF ────────────────────────────────────────────────────────────────────

function gifBuffer(width = 4, height = 4, { frames = 1, trailer = true } = {}) {
  const parts = [];
  parts.push(Buffer.from('GIF89a', 'latin1'));
  const lsd = Buffer.alloc(7);
  lsd.writeUInt16LE(width, 0);
  lsd.writeUInt16LE(height, 2);
  lsd[4] = 0x80 | 0x00 | 0x00; // global colour table, 2 entries
  lsd[5] = 0;
  lsd[6] = 0;
  parts.push(lsd);
  parts.push(Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff, 0xff])); // GCT

  if (frames > 1) {
    parts.push(Buffer.from([0x21, 0xff, 0x0b]));
    parts.push(Buffer.from('NETSCAPE2.0', 'latin1'));
    parts.push(Buffer.from([0x03, 0x01, 0x00, 0x00, 0x00]));
  }
  for (let f = 0; f < frames; f++) {
    const gce = Buffer.from([0x21, 0xf9, 0x04, 0x04, 0x0a, 0x00, 0x00, 0x00]);
    parts.push(gce);
    const descriptor = Buffer.alloc(10);
    descriptor[0] = 0x2c;
    descriptor.writeUInt16LE(0, 1);
    descriptor.writeUInt16LE(0, 3);
    descriptor.writeUInt16LE(width, 5);
    descriptor.writeUInt16LE(height, 7);
    descriptor[9] = 0x00;
    parts.push(descriptor);
    parts.push(Buffer.from([0x02, 0x02, 0x44, 0x01, 0x00])); // minimal LZW data
  }
  if (trailer) parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

// ─── BMP ────────────────────────────────────────────────────────────────────

function bmpBuffer(width = 3, height = 3) {
  const rowSize = Math.ceil((24 * width) / 32) * 4;
  const pixelBytes = rowSize * height;
  const buffer = Buffer.alloc(54 + pixelBytes);
  buffer.write('BM', 0, 'latin1');
  buffer.writeUInt32LE(buffer.length, 2);
  buffer.writeUInt32LE(54, 10);      // pixel data offset
  buffer.writeUInt32LE(40, 14);      // DIB header size
  buffer.writeInt32LE(width, 18);
  buffer.writeInt32LE(height, 22);
  buffer.writeUInt16LE(1, 26);       // planes
  buffer.writeUInt16LE(24, 28);      // bits per pixel
  buffer.writeUInt32LE(0, 30);       // compression: none
  buffer.writeUInt32LE(pixelBytes, 34);
  return buffer;
}

// ─── WebP ───────────────────────────────────────────────────────────────────

function webpChunk(fourcc, payload) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 'latin1');
  header.writeUInt32LE(payload.length, 4);
  const pad = payload.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return Buffer.concat([header, payload, pad]);
}

function webpBuffer(width = 4, height = 4, { lossless = true, animated = false } = {}) {
  const chunks = [];

  if (animated) {
    // VP8X: flags + reserved + canvas size (minus one, 24-bit LE)
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x02 | 0x10; // animation + alpha
    const w = width - 1;
    const h = height - 1;
    vp8x[4] = w & 0xff; vp8x[5] = (w >> 8) & 0xff; vp8x[6] = (w >> 16) & 0xff;
    vp8x[7] = h & 0xff; vp8x[8] = (h >> 8) & 0xff; vp8x[9] = (h >> 16) & 0xff;
    chunks.push(webpChunk('VP8X', vp8x));

    const anmf = Buffer.alloc(16);
    const aw = width - 1;
    const ah = height - 1;
    anmf[6] = aw & 0xff; anmf[7] = (aw >> 8) & 0xff; anmf[8] = (aw >> 16) & 0xff;
    anmf[9] = ah & 0xff; anmf[10] = (ah >> 8) & 0xff; anmf[11] = (ah >> 16) & 0xff;
    chunks.push(webpChunk('ANMF', anmf));
  } else if (lossless) {
    const vp8l = Buffer.alloc(5);
    vp8l[0] = 0x2f; // signature
    const bits = (((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)) >>> 0;
    vp8l.writeUInt32LE(bits, 1);
    chunks.push(webpChunk('VP8L', vp8l));
  } else {
    const vp8 = Buffer.alloc(10);
    vp8[0] = 0x00; vp8[1] = 0x00; vp8[2] = 0x00;
    vp8[3] = 0x9d; vp8[4] = 0x01; vp8[5] = 0x2a;
    vp8.writeUInt16LE(width & 0x3fff, 6);
    vp8.writeUInt16LE(height & 0x3fff, 8);
    chunks.push(webpChunk('VP8 ', vp8));
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length + 4, 4);
  header.write('WEBP', 8, 'latin1');
  return Buffer.concat([header, body]);
}

// ─── TIFF / ICO ─────────────────────────────────────────────────────────────

function tiffBuffer(width = 6, height = 5) {
  const entries = 2;
  const buffer = Buffer.alloc(8 + 2 + entries * 12 + 4);
  buffer.write('II', 0, 'latin1');
  buffer.writeUInt16LE(42, 2);
  buffer.writeUInt32LE(8, 4); // IFD offset
  buffer.writeUInt16LE(entries, 8);
  const writeEntry = (index, tag, type, value) => {
    const at = 10 + index * 12;
    buffer.writeUInt16LE(tag, at);
    buffer.writeUInt16LE(type, at + 2);
    buffer.writeUInt32LE(1, at + 4);
    buffer.writeUInt16LE(value, at + 8);
  };
  writeEntry(0, 256, 3, width);
  writeEntry(1, 257, 3, height);
  buffer.writeUInt32LE(0, 10 + entries * 12);
  return buffer;
}

function icoBuffer(width = 16, height = 16) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.alloc(16);
  entry[0] = width === 256 ? 0 : width;
  entry[1] = height === 256 ? 0 : height;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  const pixels = Buffer.alloc(40);
  entry.writeUInt32LE(pixels.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pixels]);
}

// ─── ISO-BMFF (MP4 / MOV / M4V / 3GP / M4A) ────────────────────────────────

function box(type, ...payloads) {
  const body = Buffer.concat(payloads);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length + 8, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}

function fullBox(type, version, flags, ...payloads) {
  const head = Buffer.alloc(4);
  head[0] = version;
  head.writeUIntBE(flags, 1, 3);
  return box(type, head, ...payloads);
}

function ftyp(major, compatible = [major]) {
  const body = Buffer.concat([
    Buffer.from(major.padEnd(4, ' '), 'latin1'),
    Buffer.from([0, 0, 0, 0]),
    ...compatible.map((brand) => Buffer.from(brand.padEnd(4, ' '), 'latin1')),
  ]);
  return box('ftyp', body);
}

function mvhd(timescale, duration) {
  const body = Buffer.alloc(96);
  body.writeUInt32BE(timescale, 8);
  body.writeUInt32BE(duration, 12);
  body.writeUInt32BE(0x00010000, 16); // rate 1.0
  body.writeUInt16BE(0x0100, 20);     // volume 1.0
  return fullBox('mvhd', 0, 0, body);
}

function tkhd(width, height, trackID = 1, timescale = 1000, duration = 1000) {
  const body = Buffer.alloc(80);
  body.writeUInt32BE(trackID, 8);
  body.writeUInt32BE(duration, 16);
  body.writeUInt16BE(0, 32);
  body.writeUInt16BE(0, 34);
  body.writeUInt16BE(0, 36);
  body.writeUInt16BE(0, 38);
  body.writeUInt32BE(width * 65536, 72);
  body.writeUInt32BE(height * 65536, 76);
  return fullBox('tkhd', 0, 3, body);
}

function mdhd(timescale, duration) {
  const body = Buffer.alloc(20);
  body.writeUInt32BE(timescale, 8);
  body.writeUInt32BE(duration, 12);
  return fullBox('mdhd', 0, 0, body);
}

function hdlr(type) {
  const body = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from(type, 'latin1'),
    Buffer.alloc(3 * 4),
    Buffer.from('\0', 'latin1'),
  ]);
  return fullBox('hdlr', 0, 0, body);
}

function stsd(entryType) {
  const entryCount = Buffer.alloc(4);
  entryCount.writeUInt32BE(1);
  const sampleEntry = Buffer.alloc(8);
  sampleEntry.writeUInt32BE(8, 0);
  sampleEntry.write(entryType, 4, 'latin1');
  return fullBox('stsd', 0, 0, entryCount, sampleEntry);
}

function videoTrack(width, height, { timescale = 1000, duration = 1000, codec = 'avc1' } = {}) {
  const stbl = box('stbl', stsd(codec));
  const minf = box('minf', stbl);
  const mdia = box('mdia', mdhd(timescale, duration), hdlr('vide'), minf);
  return box('trak', tkhd(width, height, 1, timescale, duration), mdia);
}

function audioTrack({ timescale = 44100, duration = 44100, codec = 'mp4a' } = {}) {
  const stbl = box('stbl', stsd(codec));
  const minf = box('minf', stbl);
  const mdia = box('mdia', mdhd(timescale, duration), hdlr('soun'), minf);
  const body = Buffer.alloc(76);
  body.writeUInt32BE(duration, 16);
  body.writeUInt16BE(0x0100, 32);
  return box('trak', fullBox('tkhd', 0, 3, body), mdia);
}

function mp4Buffer({
  width = 320,
  height = 240,
  seconds = 2,
  brand = 'isom',
  compatible = ['isom', 'iso2', 'avc1', 'mp41'],
  audio = true,
  withMoov = true,
} = {}) {
  const parts = [ftyp(brand, compatible)];
  if (withMoov) {
    const duration = Math.round(seconds * 1000);
    const moov = box(
      'moov',
      mvhd(1000, duration),
      videoTrack(width, height, { duration }),
      ...(audio ? [audioTrack({ duration: Math.round(seconds * 44100) })] : []),
    );
    parts.push(moov);
  }
  parts.push(box('mdat', Buffer.alloc(64)));
  return Buffer.concat(parts);
}

function m4aBuffer({ seconds = 2, sampleRate = 44100 } = {}) {
  const duration = Math.round(seconds * 1000);
  const moov = box('moov', mvhd(1000, duration), audioTrack({ timescale: sampleRate, duration: Math.round(seconds * sampleRate) }));
  return Buffer.concat([ftyp('M4A ', ['M4A ', 'isom', 'mp42']), moov, box('mdat', Buffer.alloc(32))]);
}

// ─── WAV / AIFF ─────────────────────────────────────────────────────────────

function wavBuffer({ seconds = 1, sampleRate = 8000, channels = 1, bits = 16 } = {}) {
  const byteRate = (sampleRate * channels * bits) / 8;
  const dataSize = Math.round(byteRate * seconds);
  const fmt = Buffer.alloc(24);
  fmt.write('fmt ', 0, 'latin1');
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8);            // PCM
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(byteRate, 16);
  fmt.writeUInt16LE((channels * bits) / 8, 20);
  fmt.writeUInt16LE(bits, 22);

  const dataHeader = Buffer.alloc(8);
  dataHeader.write('data', 0, 'latin1');
  dataHeader.writeUInt32LE(dataSize, 4);

  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), fmt, dataHeader, Buffer.alloc(dataSize)]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

function aiffBuffer({ seconds = 1, sampleRate = 8000, channels = 1 } = {}) {
  const frames = Math.round(sampleRate * seconds);
  const comm = Buffer.alloc(8 + 18);
  comm.write('COMM', 0, 'latin1');
  comm.writeUInt32BE(18, 4);
  comm.writeUInt16BE(channels, 8);
  comm.writeUInt32BE(frames, 10);
  comm.writeUInt16BE(16, 14);
  // 80-bit extended sample rate
  comm[16] = 0x40; comm[17] = 0x0b;
  comm.writeUInt32BE((sampleRate << 19) >>> 0, 18);
  comm.writeUInt32BE(0, 22);

  const ssnd = Buffer.alloc(8 + 8 + frames * channels * 2);
  ssnd.write('SSND', 0, 'latin1');
  ssnd.writeUInt32BE(ssnd.length - 8, 4);

  const body = Buffer.concat([Buffer.from('AIFF', 'latin1'), comm, ssnd]);
  const header = Buffer.alloc(8);
  header.write('FORM', 0, 'latin1');
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

// ─── MP3 / FLAC / Ogg / AAC / AMR / ASF ─────────────────────────────────────

function mp3Buffer({ seconds = 1, sampleRate = 44100, xing = true } = {}) {
  const bitrateKbps = 128;
  const frameLength = Math.floor((144 * bitrateKbps * 1000) / sampleRate);
  const frames = Math.max(1, Math.round((seconds * sampleRate) / 1152));

  const id3 = Buffer.concat([
    Buffer.from('ID3', 'latin1'),
    Buffer.from([0x03, 0x00, 0x00]),
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
  ]);

  const makeFrame = (withXing) => {
    const frame = Buffer.alloc(frameLength);
    frame[0] = 0xff;
    frame[1] = 0xfb; // MPEG1 Layer III
    frame[2] = (9 << 4) | (0 << 2) | 0; // 128 kbps, 44100 Hz
    frame[3] = 0x44; // joint stereo
    if (withXing) {
      const at = 4 + 32; // side info for MPEG1 joint stereo
      frame.write('Xing', at, 'latin1');
      frame.writeUInt32BE(0x01, at + 4); // frames flag
      frame.writeUInt32BE(frames, at + 8);
    }
    return frame;
  };

  const parts = [id3, makeFrame(xing)];
  for (let i = 1; i < frames; i++) parts.push(makeFrame(false));
  return Buffer.concat(parts);
}

function flacBuffer({ seconds = 1, sampleRate = 44100, channels = 2 } = {}) {
  const totalSamples = Math.round(sampleRate * seconds);
  const streamInfo = Buffer.alloc(34);
  streamInfo.writeUInt16BE(4096, 0);  // min block size
  streamInfo.writeUInt16BE(4096, 2);  // max block size
  // sample rate (20 bits) | channels-1 (3 bits) | bits-1 (5 bits) | total samples (36 bits)
  const bits = (BigInt(sampleRate) << 44n) |
    (BigInt(channels - 1) << 41n) |
    (BigInt(15) << 36n) |
    BigInt(totalSamples);
  streamInfo.writeBigUInt64BE(bits, 10);

  const blockHeader = Buffer.from([0x00, 0x00, 0x00, 0x22]); // last block, type 0, length 34
  const padding = Buffer.from([0x81, 0x00, 0x00, 0x02, 0x00, 0x00]);
  return Buffer.concat([Buffer.from('fLaC', 'latin1'), blockHeader, streamInfo, padding]);
}

function oggPage(payload, { granule = 0n, headerType = 0 } = {}) {
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'latin1');
  header[4] = 0;
  header[5] = headerType;
  header.writeBigUInt64LE(granule, 6);
  header.writeUInt32LE(0, 14);
  header.writeUInt32LE(0, 18);
  header.writeUInt32LE(0, 22);
  header[26] = 1; // one segment
  return Buffer.concat([header, Buffer.from([payload.length]), payload]);
}

function oggOpusBuffer({ seconds = 1 } = {}) {
  const opusHead = Buffer.concat([
    Buffer.from('OpusHead', 'latin1'),
    Buffer.from([1, 2]),        // version, channels
    Buffer.from([0x38, 0x01]),  // pre-skip
    Buffer.from([0x80, 0xbb, 0x00, 0x00]), // 48000 Hz
    Buffer.from([0x00, 0x00, 0x00]),
  ]);
  const bos = oggPage(opusHead, { headerType: 0x02 });
  const audio = oggPage(Buffer.from([0xfc, 0xff, 0xfe]), {
    granule: BigInt(Math.round(seconds * 48000)),
    headerType: 0x04,
  });
  return Buffer.concat([bos, audio]);
}

function oggVorbisBuffer({ seconds = 1 } = {}) {
  const identification = Buffer.concat([
    Buffer.from([0x01]),
    Buffer.from('vorbis', 'latin1'),
    Buffer.alloc(4),
    Buffer.from([2]),           // channels
    Buffer.from([0x44, 0xac, 0x00, 0x00]), // 44100 Hz LE
  ]);
  const bos = oggPage(identification, { headerType: 0x02 });
  const audio = oggPage(Buffer.from([0x00]), {
    granule: BigInt(Math.round(seconds * 44100)),
    headerType: 0x04,
  });
  return Buffer.concat([bos, audio]);
}

function aacBuffer({ seconds = 1, sampleRate = 44100 } = {}) {
  const sampleRateIndex = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350].indexOf(sampleRate);
  const frames = Math.max(1, Math.round((seconds * sampleRate) / 1024));
  const frameLength = 64;
  const parts = [];
  for (let i = 0; i < frames; i++) {
    const frame = Buffer.alloc(frameLength);
    frame[0] = 0xff;
    frame[1] = 0xf1; // MPEG-4, layer 0, no CRC
    frame[2] = ((sampleRateIndex & 0x0f) << 2);
    frame[3] = ((frameLength >> 11) & 0x03) | 0x00;
    frame[4] = (frameLength >> 3) & 0xff;
    frame[5] = ((frameLength & 0x07) << 5) | 0x1f;
    frame[6] = 0xfc;
    parts.push(frame);
  }
  return Buffer.concat(parts);
}

function amrBuffer({ seconds = 1 } = {}) {
  const parts = [Buffer.from('#!AMR\n', 'latin1')];
  const frames = Math.round(seconds * 50); // 20 ms per frame
  for (let i = 0; i < frames; i++) {
    const frame = Buffer.alloc(12); // frame type 0 → 12 bytes
    frame[0] = 0x00; // frame type 0 (AMR 4.75 kbit/s), no padding
    parts.push(frame);
  }
  return Buffer.concat(parts);
}

function asfBuffer({ seconds = 1, video = false } = {}) {
  const headerGuid = Buffer.from([
    0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
    0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
  ]);
  const filePropsGuid = Buffer.from([
    0x8c, 0xab, 0xdc, 0xa1, 0xa9, 0x47, 0x11, 0xcf,
    0x8e, 0xe4, 0x00, 0xc0, 0x0c, 0x20, 0x53, 0x65,
  ]);

  // File Properties Object body, in the order the ASF spec defines.
  const props = Buffer.alloc(72);
  props.writeBigUInt64LE(104n, 0);                                      // object size
  props.writeBigUInt64LE(0n, 24);                                       // file size
  props.writeBigUInt64LE(0n, 32);                                       // creation date
  props.writeBigUInt64LE(1n, 40);                                       // data packets
  props.writeBigUInt64LE(BigInt(Math.round(seconds * 10_000_000)), 48); // play duration (100 ns)
  props.writeBigUInt64LE(BigInt(Math.round(seconds * 1000)), 56);       // send duration
  props.writeBigUInt64LE(0n, 64);                                       // preroll (ms)

  const marker = Buffer.from(video ? 'WMV video stream' : 'WMA audio stream', 'latin1');
  return Buffer.concat([headerGuid, filePropsGuid, props, marker]);
}

// ─── Documents / archives ───────────────────────────────────────────────────

function zipBuffer(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = Buffer.from(content);
    const nameBuffer = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuffer, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);

    offset += local.length + nameBuffer.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuffer, eocd]);
}

function docxBuffer() {
  return zipBuffer({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'word/document.xml': '<?xml version="1.0"?><w:document/>',
  });
}

function xlsxBuffer() {
  return zipBuffer({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook/>',
  });
}

function pptxBuffer() {
  return zipBuffer({
    '[Content_Types].xml': '<?xml version="1.0"?><Types/>',
    'ppt/presentation.xml': '<?xml version="1.0"?><p:presentation/>',
  });
}

function ole2Buffer(streamName) {
  const header = Buffer.alloc(512);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header, 0);
  header.writeUInt16LE(0x3e, 24);
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);  // 512-byte sectors
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(1, 44);  // one FAT sector
  header.writeUInt32LE(4096, 56);
  const name = Buffer.from(streamName, 'utf16le');
  return Buffer.concat([header, name, Buffer.alloc(512)]);
}

function pdfBuffer({ text = 'Kaisha FCA test document', eof = true } = {}) {
  const content = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>>endobj',
    `4 0 obj<</Length ${content.length}>>stream\n${content}\nendstream endobj`,
  ];
  const body = objects.join('\n');
  return Buffer.from(
    `%PDF-1.4\n${body}\nxref\n0 5\n0000000000 65535 f \ntrailer<</Size 5/Root 1 0 R>>\nstartxref\n0\n${eof ? '%%EOF\n' : ''}`,
    'latin1',
  );
}

function rarBuffer() {
  return Buffer.concat([
    Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]),
    Buffer.alloc(64),
  ]);
}

function sevenZBuffer() {
  return Buffer.concat([
    Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]),
    Buffer.alloc(64),
  ]);
}

// ─── EBML (WebM / MKV) ──────────────────────────────────────────────────────

function ebmlVint(value) {
  // 8-byte length vint (sufficient for fixtures)
  const buffer = Buffer.alloc(8);
  buffer.writeUIntBE(value, 2, 6);
  buffer[0] = 0x01;
  return buffer;
}

function ebmlElement(id, payload) {
  const idBuffer = Buffer.from(id);
  return Buffer.concat([idBuffer, ebmlVint(payload.length), payload]);
}

function ebmlUint(value) {
  if (value < 0x100) return Buffer.from([value]);
  if (value < 0x10000) { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; }
  const b = Buffer.alloc(4);
  b.writeUInt32BE(value);
  return b;
}

function ebmlFloat(value) {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value);
  return b;
}

function webmBuffer({ seconds = 2, width = 640, height = 360, docType = 'webm' } = {}) {
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], Buffer.concat([
    ebmlElement([0x42, 0x86], Buffer.from([1])),
    ebmlElement([0x42, 0xf7], Buffer.from([1])),
    ebmlElement([0x42, 0xf2], Buffer.from(docType, 'latin1')),
    ebmlElement([0x42, 0xf3], Buffer.from([4])),
  ]));

  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], Buffer.concat([
    ebmlElement([0x2a, 0xd7, 0xb1], ebmlUint(1_000_000)), // 1 ms
    ebmlElement([0x44, 0x89], ebmlFloat(seconds * 1000)),
  ]));

  const trackEntry = ebmlElement([0xae], Buffer.concat([
    ebmlElement([0xd7], ebmlUint(1)),
    ebmlElement([0x83], ebmlUint(1)), // video
    ebmlElement([0xb0], ebmlUint(width)),
    ebmlElement([0xba], ebmlUint(height)),
  ]));
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], trackEntry);

  const segmentBody = Buffer.concat([info, tracks]);
  const segment = Buffer.concat([
    Buffer.from([0x18, 0x53, 0x80, 0x67]),
    ebmlVint(segmentBody.length),
    segmentBody,
  ]);

  return Buffer.concat([ebmlHeader, segment]);
}

// ─── MPEG / TS / AVI ────────────────────────────────────────────────────────

function tsBuffer({ packets = 8 } = {}) {
  const parts = [];
  for (let i = 0; i < packets; i++) {
    const packet = Buffer.alloc(188, 0xff);
    packet[0] = 0x47;
    packet[1] = 0x40;
    packet[2] = 0x00;
    packet[3] = 0x10 | (i & 0x0f);
    parts.push(packet);
  }
  return Buffer.concat(parts);
}

function mpegBuffer() {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x01, 0xba, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x89, 0xc3, 0xf8]),
    Buffer.from([0x00, 0x00, 0x01, 0xb3, 0x14, 0x00, 0xf0, 0x13, 0xff, 0xff]),
    Buffer.from([0x00, 0x00, 0x01, 0xc0, 0x00, 0x00]),
    Buffer.alloc(64),
  ]);
}

function aviBuffer({ width = 320, height = 240 } = {}) {
  const avih = Buffer.alloc(64);
  avih.write('avih', 0, 'latin1');
  avih.writeUInt32LE(56, 4);
  avih.writeUInt32LE(width, 40);
  avih.writeUInt32LE(height, 44);
  const movi = Buffer.concat([Buffer.from('movi', 'latin1'), Buffer.alloc(128)]);
  const body = Buffer.concat([Buffer.from('AVI ', 'latin1'), avih, Buffer.from('LIST', 'latin1'), movi]);
  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

// ─── Text ───────────────────────────────────────────────────────────────────

function jsonBuffer() {
  return Buffer.from(JSON.stringify({ project: 'Kaisha FCA', media: true }, null, 2), 'utf8');
}

function csvBuffer() {
  return Buffer.from('id,name,role\n1,Aldwin,author\n2,Kaisha FCA,project\n', 'utf8');
}

function txtBuffer() {
  return Buffer.from('Kaisha FCA media pipeline fixture.\nSecond line of plain text.\n', 'utf8');
}

module.exports = {
  crc32,
  pngBuffer,
  jpegBuffer,
  gifBuffer,
  bmpBuffer,
  webpBuffer,
  tiffBuffer,
  icoBuffer,
  mp4Buffer,
  m4aBuffer,
  wavBuffer,
  aiffBuffer,
  mp3Buffer,
  flacBuffer,
  oggOpusBuffer,
  oggVorbisBuffer,
  aacBuffer,
  amrBuffer,
  asfBuffer,
  zipBuffer,
  docxBuffer,
  xlsxBuffer,
  pptxBuffer,
  ole2Buffer,
  pdfBuffer,
  rarBuffer,
  sevenZBuffer,
  webmBuffer,
  tsBuffer,
  mpegBuffer,
  aviBuffer,
  jsonBuffer,
  csvBuffer,
  txtBuffer,
};
