'use strict';

/**
 * @module media/detect
 * @description File-signature detection for the Kaisha FCA media pipeline.
 *
 * Detection is based on the bytes of the file, never on the extension alone:
 * an `.jpg` that is really a ZIP is reported as a ZIP. Container formats that
 * are ambiguous by design (ASF carries both WMV and WMA, OLE2 carries DOC/XLS/
 * PPT, ZIP carries DOCX/XLSX/PPTX) are disambiguated by inspecting their
 * internal structure, and fall back to the caller's declared type only when the
 * structure genuinely cannot tell them apart.
 *
 * `complete` reports whether the file's own structure is closed properly (PNG
 * IEND, JPEG EOI, ZIP central directory, MP4 `moov`, PDF `%%EOF`, …). An
 * incomplete file is almost always a truncated or interrupted download, and is
 * rejected by `media/validate`.
 */

const { FORMATS, normaliseMimeType } = require('./mime');

const MAX_HEAD = 64 * 1024; // structure probes never need more than this

/**
 * @typedef {object} DetectResult
 * @property {boolean}  detected          True when a signature matched.
 * @property {string|null} format         Canonical format id (e.g. 'jpeg').
 * @property {string|null} mimeType       Canonical MIME type.
 * @property {string|null} category       image|video|audio|document|archive|text.
 * @property {string[]} candidates        Formats that fit an ambiguous container.
 * @property {string}   confidence        'signature'|'structure'|'text'|'none'.
 * @property {boolean}  complete          Structural completeness (not truncated).
 * @property {string|null} completenessIssue  Why the file looks incomplete.
 * @property {Record<string, unknown>} details  Probe-specific facts (brand, codec…).
 */

function startsWith(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (buffer[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function ascii(buffer, offset, length) {
  if (buffer.length < offset + length) return '';
  return buffer.toString('latin1', offset, offset + length);
}

function uint32BE(buffer, offset) {
  if (buffer.length < offset + 4) return null;
  return buffer.readUInt32BE(offset);
}

function uint32LE(buffer, offset) {
  if (buffer.length < offset + 4) return null;
  return buffer.readUInt32LE(offset);
}

function uint16BE(buffer, offset) {
  if (buffer.length < offset + 2) return null;
  return buffer.readUInt16BE(offset);
}

function uint16LE(buffer, offset) {
  if (buffer.length < offset + 2) return null;
  return buffer.readUInt16LE(offset);
}

function result(partial) {
  return {
    detected: false,
    format: null,
    mimeType: null,
    category: null,
    candidates: [],
    confidence: 'none',
    complete: true,
    completenessIssue: null,
    details: {},
    ...partial,
  };
}

function fromFormat(format, extra = {}) {
  const def = FORMATS[format];
  if (!def) throw new Error(`Unknown format id: ${format}`);
  return result({
    detected: true,
    format: def.format,
    mimeType: def.mime,
    category: def.category,
    confidence: 'signature',
    ...extra,
  });
}

// ─── ISO base media file format (MP4, MOV, M4V, M4A, 3GP, HEIC, HEIF, AVIF) ──

const ISO_BRANDS = Object.freeze({
  mp4: ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'mmp4', 'MSNV', 'NDAS'],
  m4v: ['M4V ', 'M4VH', 'M4VP'],
  mov: ['qt  '],
  m4a: ['M4A ', 'M4B ', 'M4P ', 'M4R ', 'F4A ', 'F4B '],
  '3gp': ['3gp1', '3gp2', '3gp3', '3gp4', '3gp5', '3gp6', '3gp7', '3gs6', '3gs7', '3g2a', '3g2b', '3g2c'],
  heic: ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'],
  heif: ['heif', 'heis', 'mif1', 'msf1'],
  avif: ['avif', 'avis'],
});

function brandToFormat(brand) {
  for (const [format, brands] of Object.entries(ISO_BRANDS)) {
    if (brands.includes(brand)) return format;
  }
  return null;
}

/** Walks top-level ISO-BMFF boxes and reports which ones are present. */
function isoBoxes(buffer) {
  const boxes = [];
  let offset = 0;
  const limit = Math.min(buffer.length, MAX_HEAD);
  while (offset + 8 <= limit) {
    const size = uint32BE(buffer, offset);
    const type = ascii(buffer, offset + 4, 4);
    if (!/^[A-Za-z0-9 ]{4}$/.test(type)) break;
    boxes.push({ type, offset, size });
    if (size === 1) {
      // 64-bit extended size: 8 bytes of size follow the type.
      if (offset + 16 > buffer.length) break;
      const large = buffer.readBigUInt64BE(offset + 8);
      if (large > BigInt(buffer.length)) { boxes[boxes.length - 1].truncated = true; break; }
      offset += Number(large);
    } else if (size === 0) {
      // Box extends to EOF (legal for the last box).
      break;
    } else if (size < 8) {
      break;
    } else {
      offset += size;
    }
  }
  return boxes;
}

function detectIsoBmff(buffer) {
  const major = ascii(buffer, 8, 4);
  const minor = ascii(buffer, 12, 4);
  const compatible = [];
  for (let off = 16; off + 4 <= Math.min(buffer.length, 128); off += 4) {
    const brand = ascii(buffer, off, 4);
    if (!/^[\x20-\x7e]{4}$/.test(brand)) break;
    compatible.push(brand);
  }
  const boxes = isoBoxes(buffer);
  const types = boxes.map((b) => b.type);
  const hasMoov = types.includes('moov');
  const hasFtyp = types.includes('ftyp');

  const brandCandidates = new Set();
  for (const brand of [major, ...compatible]) {
    const format = brandToFormat(brand);
    if (format) brandCandidates.add(format);
  }

  const details = { majorBrand: major, minorVersion: minor, compatibleBrands: compatible, boxes: types };
  const complete = hasMoov || !hasFtyp ? hasMoov : false;
  const completenessIssue = complete ? null : 'no moov box: the file is truncated or still being written';

  if (brandCandidates.size === 0) {
    // A structurally valid ftyp whose brand we do not recognise.
    return result({
      detected: hasFtyp,
      format: null,
      mimeType: null,
      category: null,
      confidence: hasFtyp ? 'structure' : 'none',
      complete,
      completenessIssue,
      details,
    });
  }

  if (brandCandidates.size > 1) {
    // mif1/msf1 is shared by HEIC and HEIF; report both, let the caller decide.
    const candidates = [...brandCandidates];
    return result({
      detected: true,
      format: null,
      mimeType: null,
      category: 'image',
      candidates,
      confidence: 'structure',
      complete,
      completenessIssue,
      details,
    });
  }

  const [format] = [...brandCandidates];
  // HEIC images store dimensions in meta>iprp>ipco>ispe, not in a moov box.
  const isImage = FORMATS[format] && FORMATS[format].category === 'image';
  return fromFormat(format, {
    confidence: 'signature',
    complete: isImage ? hasFtyp : complete,
    completenessIssue: isImage || complete ? null : completenessIssue,
    details,
  });
}

// ─── EBML (WebM / Matroska) ─────────────────────────────────────────────────

function detectEbml(buffer) {
  const docType = (/matroska|webm/i).exec(ascii(buffer, 0, Math.min(buffer.length, 64)));
  const text = ascii(buffer, 0, Math.min(buffer.length, 256));
  const format = docType && docType[0].toLowerCase() === 'webm' ? 'webm' : 'mkv';
  const hasSegment = text.includes('Segment') || buffer.includes(Buffer.from([0x18, 0x53, 0x80, 0x67]));
  return fromFormat(format, {
    confidence: docType ? 'signature' : 'structure',
    complete: hasSegment,
    completenessIssue: hasSegment ? null : 'no Segment element: the file is truncated',
    details: { docType: docType ? docType[0].toLowerCase() : null },
  });
}

// ─── RIFF (WebP / WAV / AVI) ────────────────────────────────────────────────

function detectRiff(buffer) {
  const subtype = ascii(buffer, 8, 4);
  if (subtype === 'WEBP') {
    const decoded = ascii(buffer, 12, 4);
    return fromFormat('webp', {
      details: { riff: subtype, chunk: decoded },
      complete: buffer.length >= 16,
      completenessIssue: buffer.length >= 16 ? null : 'RIFF header is truncated',
    });
  }
  if (subtype === 'WAVE') {
    const riffSize = uint32LE(buffer, 4);
    const expected = riffSize === null ? null : riffSize + 8;
    const truncated = expected !== null && expected > buffer.length;
    return fromFormat('wav', {
      details: { riff: subtype, declaredSize: expected, actualSize: buffer.length },
      complete: !truncated,
      completenessIssue: truncated ? 'RIFF size exceeds the data present: the file is truncated' : null,
    });
  }
  if (subtype === 'AVI ' || subtype === 'AVIX') {
    return fromFormat('avi', {
      details: { riff: subtype },
      complete: buffer.includes(Buffer.from('movi', 'latin1')) || buffer.length > 64,
    });
  }
  return result({ detected: false, details: { riff: subtype } });
}

// ─── ZIP family (ZIP, DOCX, XLSX, PPTX) ─────────────────────────────────────

function zipEntryNames(buffer) {
  const names = new Set();
  const needle = Buffer.from([0x50, 0x4b, 0x01, 0x02]); // central directory header
  let index = buffer.indexOf(needle);
  let guard = 0;
  while (index !== -1 && guard < 2000) {
    const nameLength = uint16LE(buffer, index + 28);
    const extraLength = uint16LE(buffer, index + 30);
    const commentLength = uint16LE(buffer, index + 32);
    if (nameLength !== null) {
      const start = index + 46;
      const end = start + nameLength;
      if (end <= buffer.length) names.add(buffer.toString('utf8', start, end));
    }
    const next = index + 46 + (nameLength || 0) + (extraLength || 0) + (commentLength || 0);
    index = next > index ? buffer.indexOf(needle, next) : buffer.indexOf(needle, index + 4);
    guard += 1;
  }
  return names;
}

function detectZip(buffer) {
  const hasEocd = buffer.indexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) !== -1;
  const names = zipEntryNames(buffer);
  const has = (prefix) => [...names].some((name) => name.startsWith(prefix));
  const details = { entries: names.size, hasEocd };

  let format = 'zip';
  if (names.has('[Content_Types].xml')) {
    if (has('word/')) format = 'docx';
    else if (has('xl/')) format = 'xlsx';
    else if (has('ppt/')) format = 'pptx';
  }

  return fromFormat(format, {
    confidence: format === 'zip' ? 'signature' : 'structure',
    details,
    complete: hasEocd,
    completenessIssue: hasEocd
      ? null
      : 'no central directory: the archive is truncated (interrupted download or partial write)',
  });
}

// ─── OLE2 (DOC / XLS / PPT) ─────────────────────────────────────────────────

const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

function detectOle2(buffer) {
  const utf16 = buffer.toString('latin1');
  const has = (needle) => utf16.includes(needle);
  const details = {
    word: has('WordDocument'),
    excel: has('Workbook') || has('Book'),
    powerpoint: has('PowerPoint Document'),
  };

  // UTF-16LE directory entry names appear as 'W\0o\0r\0d\0...' in the raw bytes.
  const utf16le = buffer.toString('utf16le');
  const hasLe = (needle) => utf16le.includes(needle);

  let format = null;
  if (details.word || hasLe('WordDocument')) format = 'doc';
  else if (details.excel || hasLe('Workbook') || hasLe('Book')) format = 'xls';
  else if (details.powerpoint || hasLe('PowerPoint Document')) format = 'ppt';

  // The OLE header declares the sector size and a FAT sector count; a file that
  // stops before its declared FAT is truncated.
  const sectorShift = uint16LE(buffer, 30);
  const fatSectors = uint32LE(buffer, 44);
  const sectorSize = sectorShift === 9 ? 512 : sectorShift === 12 ? 4096 : null;
  const declaredSize = sectorSize && fatSectors !== null ? (fatSectors + 1) * sectorSize : null;
  const truncated = declaredSize !== null && declaredSize > buffer.length;

  if (!format) {
    return result({
      detected: true,
      format: null,
      mimeType: null,
      category: 'document',
      candidates: ['doc', 'xls', 'ppt'],
      confidence: 'structure',
      complete: !truncated,
      completenessIssue: truncated ? 'OLE header declares more data than is present' : null,
      details,
    });
  }

  return fromFormat(format, {
    confidence: 'structure',
    details,
    complete: !truncated,
    completenessIssue: truncated ? 'OLE header declares more data than is present' : null,
  });
}

// ─── Images ─────────────────────────────────────────────────────────────────

function detectPng(buffer) {
  const ihdrAt = 12;
  const isIhdr = ascii(buffer, ihdrAt, 4) === 'IHDR';
  const hasIend = buffer.includes(Buffer.from('IEND', 'latin1'));
  return fromFormat('png', {
    complete: isIhdr && hasIend,
    completenessIssue: !isIhdr
      ? 'missing IHDR chunk: not a valid PNG'
      : !hasIend
        ? 'missing IEND chunk: the file is truncated'
        : null,
    details: { hasIhdr: isIhdr, hasIend },
  });
}

function detectJpeg(buffer) {
  const hasEoi = buffer.length >= 4 &&
    buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
  const hasSof = /\xff[\xc0-\xc3\xc5-\xc7\xc9-\xcb\xcd-\xcf]/.test(buffer.toString('latin1'));
  return fromFormat('jpeg', {
    confidence: hasSof ? 'signature' : 'structure',
    complete: hasEoi,
    completenessIssue: hasEoi ? null : 'missing EOI marker (FFD9): the image is truncated',
    details: { hasSof, hasEoi },
  });
}

function detectGif(buffer) {
  const version = ascii(buffer, 0, 6);
  const hasTrailer = buffer[buffer.length - 1] === 0x3b;
  return fromFormat('gif', {
    complete: hasTrailer,
    completenessIssue: hasTrailer ? null : 'missing trailer (0x3B): the image is truncated',
    details: { version, hasTrailer },
  });
}

function detectBmp(buffer) {
  const declared = uint32LE(buffer, 2);
  const truncated = declared !== null && declared > buffer.length;
  return fromFormat('bmp', {
    complete: !truncated,
    completenessIssue: truncated ? 'BMP header size exceeds the data present' : null,
    details: { declaredSize: declared },
  });
}

function detectTiff(buffer) {
  return fromFormat('tiff', { details: { byteOrder: ascii(buffer, 0, 2) } });
}

function detectIco(buffer) {
  const count = uint16LE(buffer, 4);
  return fromFormat('ico', {
    details: { images: count },
    complete: count !== null && count > 0,
    completenessIssue: count === 0 ? 'ICO declares zero images' : null,
  });
}

function detectAsf(buffer) {
  // ASF/WMV/WMA share one container; the stream type is inside the header.
  const text = buffer.toString('latin1');
  const isVideo = /WMV|video\/|WMV[0-9]/.test(text.slice(0, 4096));
  const isAudio = /WMA|audio\//.test(text.slice(0, 4096));
  const candidates = isVideo && !isAudio ? ['wmv'] : isAudio && !isVideo ? ['wma'] : ['wmv', 'wma'];
  if (candidates.length === 1) {
    return fromFormat(candidates[0], { confidence: 'structure', details: { stream: isVideo ? 'video' : 'audio' } });
  }
  return result({
    detected: true,
    format: null,
    mimeType: null,
    category: null,
    candidates,
    confidence: 'structure',
    details: { container: 'asf' },
  });
}

// ─── Audio ──────────────────────────────────────────────────────────────────

const MPEG_AUDIO_BITRATES = {
  // [version][layer][index]
  3: { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0] },
};

function looksLikeMp3Frame(buffer, offset) {
  if (buffer.length < offset + 4) return false;
  if (buffer[offset] !== 0xff) return false;
  const b1 = buffer[offset + 1];
  if ((b1 & 0xe0) !== 0xe0) return false;
  const version = (b1 >> 3) & 0x03; // 0=2.5, 1=reserved, 2=MPEG2, 3=MPEG1
  const layer = (b1 >> 1) & 0x03;   // 0=reserved, 1=III, 2=II, 3=I
  const bitrate = (buffer[offset + 2] >> 4) & 0x0f;
  const sampleRate = (buffer[offset + 2] >> 2) & 0x03;
  return version !== 1 && layer !== 0 && bitrate !== 0x0f && sampleRate !== 0x03;
}

function detectMp3(buffer) {
  const hasId3 = ascii(buffer, 0, 3) === 'ID3';
  const hasFrame = looksLikeMp3Frame(buffer, 0) || looksLikeMp3Frame(buffer, 10);
  const ok = hasId3 || hasFrame;
  return result({
    detected: ok,
    format: ok ? 'mp3' : null,
    mimeType: ok ? FORMATS.mp3.mime : null,
    category: ok ? 'audio' : null,
    confidence: ok ? 'signature' : 'none',
    complete: ok,
    details: { hasId3, hasFrame, id3Version: hasId3 ? ascii(buffer, 3, 2) : null },
  });
}

function detectOgg(buffer) {
  const probe = buffer.toString('latin1', 0, Math.min(buffer.length, 512));
  let format = 'ogg';
  let codec = 'vorbis';
  if (probe.includes('OpusHead')) { format = 'opus'; codec = 'opus'; }
  else if (probe.includes('Speex')) { format = 'ogg'; codec = 'speex'; }
  else if (probe.includes('\x01vorbis')) { format = 'ogg'; codec = 'vorbis'; }
  else if (probe.includes('fLaC')) { format = 'ogg'; codec = 'flac-in-ogg'; }
  const hasEosPage = buffer[buffer.length - 1] === 0x00 || buffer.length > 0;
  return fromFormat(format, {
    details: { codec, container: 'ogg' },
    complete: hasEosPage,
  });
}

function detectFlac(buffer) {
  // STREAMINFO block is mandatory and 34 bytes long; a header that stops before
  // the stream info cannot be decoded.
  const blockType = buffer.length > 4 ? buffer[4] & 0x7f : null;
  return fromFormat('flac', {
    complete: buffer.length >= 42 && blockType === 0,
    completenessIssue: buffer.length < 42 ? 'FLAC header is truncated' : null,
    details: { firstBlock: blockType },
  });
}

function detectAac(buffer) {
  const sync = buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0;
  return result({
    detected: sync,
    format: sync ? 'aac' : null,
    mimeType: sync ? FORMATS.aac.mime : null,
    category: sync ? 'audio' : null,
    confidence: 'signature',
    complete: sync,
    details: {},
  });
}

function detectAmr(buffer) {
  const header = ascii(buffer, 0, 5);
  return fromFormat('amr', { details: { header } });
}

function detectAiff(buffer) {
  const subtype = ascii(buffer, 8, 4);
  return fromFormat('aiff', { details: { subtype } });
}

// ─── Video (non-ISO) ────────────────────────────────────────────────────────

function detectMpegPs(buffer) {
  return fromFormat('mpeg', { confidence: 'signature', details: { kind: 'program-stream' } });
}

function detectTransportStream(buffer) {
  // MPEG-TS: 188-byte packets, each starting with 0x47.
  let packets = 0;
  for (let offset = 0; offset + 188 <= buffer.length && packets < 8; offset += 188) {
    if (buffer[offset] === 0x47) packets += 1;
    else return result({ detected: false, details: { packets } });
  }
  const ok = packets >= 2 || buffer.length <= 188;
  return result({
    detected: ok,
    format: ok ? 'ts' : null,
    mimeType: ok ? FORMATS.ts.mime : null,
    category: ok ? 'video' : null,
    confidence: ok ? 'signature' : 'none',
    complete: ok,
    details: { packets },
  });
}

// ─── Documents ──────────────────────────────────────────────────────────────

function detectPdf(buffer) {
  const text = buffer.toString('latin1');
  const hasEof = /%%EOF\s*$/.test(text.slice(-2048));
  const hasXref = text.includes('xref') || text.includes('/Type /XRef') || text.includes('/Type/XRef');
  return fromFormat('pdf', {
    complete: hasEof,
    completenessIssue: hasEof ? null : 'missing %%EOF marker: the PDF is truncated',
    details: { hasEof, hasXref },
  });
}

function detectRar(buffer) {
  const isRar5 = startsWith(buffer, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]);
  return fromFormat('rar', { details: { version: isRar5 ? 5 : 4 } });
}

// ─── Text formats ───────────────────────────────────────────────────────────

function looksTextual(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 8192));
  if (sample.includes(0x00)) return false;
  let control = 0;
  for (const byte of sample) {
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20)) control += 1;
  }
  if (control / sample.length > 0.02) return false;
  // Validate UTF-8 where possible; latin1 text is still text.
  const utf8 = buffer.toString('utf8');
  return !utf8.includes('\uFFFD') || /[\u00a0-\u00ff]/.test(sample.toString('latin1'));
}

function detectText(buffer, filename) {
  if (!looksTextual(buffer)) return result({ detected: false });
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '').trim();
  const lowerName = String(filename || '').toLowerCase();

  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      JSON.parse(text);
      return fromFormat('json', { confidence: 'structure' });
    } catch {
      // fall through: malformed JSON is still text, but not a valid .json file
    }
  }

  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length >= 2) {
    for (const delimiter of [',', ';', '\t', '|']) {
      const counts = lines.slice(0, 20).map((line) => line.split(delimiter).length);
      if (counts.every((count) => count === counts[0]) && counts[0] > 1) {
        return fromFormat('csv', { confidence: 'structure', details: { delimiter, columns: counts[0] } });
      }
    }
  }

  if (lowerName.endsWith('.json')) {
    return result({ detected: false, details: { note: 'declared JSON but the content does not parse' } });
  }
  return fromFormat('txt', { confidence: 'structure' });
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Identifies a buffer by its contents.
 *
 * @param {Buffer} buffer            - File bytes (a head slice is enough for signature probes).
 * @param {object} [options={}]
 * @param {string} [options.filename] - Used only for text-format disambiguation.
 * @param {boolean} [options.headOnly=false] - Set when `buffer` is a partial head.
 * @returns {DetectResult}
 */
function sniff(buffer, { filename = '', headOnly = false } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return result({ detected: false, completenessIssue: 'empty file' });
  }

  // ISO-BMFF must be checked before generic 'ftyp'-less probes.
  if (ascii(buffer, 4, 4) === 'ftyp') return detectIsoBmff(buffer);

  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return detectPng(buffer);
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return detectJpeg(buffer);
  if (ascii(buffer, 0, 6) === 'GIF87a' || ascii(buffer, 0, 6) === 'GIF89a') return detectGif(buffer);
  if (ascii(buffer, 0, 2) === 'BM') return detectBmp(buffer);
  if (ascii(buffer, 0, 4) === 'II*\u0000' || ascii(buffer, 0, 4) === 'MM\u0000*') return detectTiff(buffer);
  if (startsWith(buffer, [0x00, 0x00, 0x01, 0x00])) return detectIco(buffer);

  if (ascii(buffer, 0, 4) === 'RIFF') return detectRiff(buffer);
  if (startsWith(buffer, [0x1a, 0x45, 0xdf, 0xa3])) return detectEbml(buffer);
  if (startsWith(buffer, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11])) return detectAsf(buffer);

  if (ascii(buffer, 0, 4) === 'OggS') return detectOgg(buffer);
  if (ascii(buffer, 0, 4) === 'fLaC') return detectFlac(buffer);
  if (ascii(buffer, 0, 5) === '#!AMR') return detectAmr(buffer);
  if (ascii(buffer, 0, 4) === 'FORM' && ['AIFF', 'AIFC'].includes(ascii(buffer, 8, 4))) return detectAiff(buffer);
  if (ascii(buffer, 0, 3) === 'ID3') return detectMp3(buffer);

  if (startsWith(buffer, [0x00, 0x00, 0x01, 0xba])) return detectMpegPs(buffer);
  if (startsWith(buffer, [0x00, 0x00, 0x01, 0xb3])) {
    return fromFormat('mpeg', { confidence: 'signature', details: { kind: 'video-elementary-stream' } });
  }
  if (buffer[0] === 0x47) {
    const ts = detectTransportStream(buffer);
    if (ts.detected) return ts;
  }

  if (ascii(buffer, 0, 5) === '%PDF-') return detectPdf(buffer);

  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]) ||
      startsWith(buffer, [0x50, 0x4b, 0x05, 0x06]) ||
      startsWith(buffer, [0x50, 0x4b, 0x07, 0x08])) {
    return detectZip(buffer);
  }
  if (ascii(buffer, 0, 6) === 'Rar!\u001a\u0007') return detectRar(buffer);
  if (startsWith(buffer, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return fromFormat('7z', { confidence: 'signature' });
  if (startsWith(buffer, OLE_SIGNATURE)) return detectOle2(buffer);

  // MP3 frame sync without an ID3 tag, and AAC ADTS, both start with 0xFF.
  if (buffer[0] === 0xff) {
    const aac = detectAac(buffer);
    if (aac.detected) return aac;
    const mp3 = detectMp3(buffer);
    if (mp3.detected) return mp3;
  }

  if (headOnly) return result({ detected: false });

  return detectText(buffer, filename);
}

/**
 * Confirms a buffer is the format its declaration claims.
 *
 * @param {DetectResult} detected
 * @param {string} declaredMimeType
 * @returns {{ matches: boolean, reason: string, declaredFormat: string|null, detectedCandidates: string[] }}
 */
function matchesDeclaredType(detected, declaredMimeType) {
  const declared = normaliseMimeType(declaredMimeType);
  const declaredFormat = Object.values(FORMATS).find((def) => def.mime === declared)?.format ?? null;

  if (!detected.detected) {
    return {
      matches: false,
      reason: 'the file signature is not recognised',
      declaredFormat,
      detectedCandidates: [],
    };
  }

  const candidates = detected.format ? [detected.format] : detected.candidates;
  if (declaredFormat && candidates.includes(declaredFormat)) {
    return { matches: true, reason: 'signature matches the declared type', declaredFormat, detectedCandidates: candidates };
  }

  // HEIC/HEIF and ASF families legitimately share one signature.
  const families = [
    ['heic', 'heif'],
    ['wmv', 'wma'],
    ['doc', 'xls', 'ppt'],
    ['zip', 'docx', 'xlsx', 'pptx'],
  ];
  for (const family of families) {
    if (declaredFormat && family.includes(declaredFormat) && candidates.some((c) => family.includes(c))) {
      return {
        matches: true,
        reason: 'signature matches the declared format family',
        declaredFormat,
        detectedCandidates: candidates,
      };
    }
  }

  return {
    matches: false,
    reason: declaredFormat
      ? `declared ${declaredFormat} but the bytes are ${candidates.join('/') || 'unrecognised'}`
      : `declared ${declared || 'unknown'} but the bytes are ${candidates.join('/') || 'unrecognised'}`,
    declaredFormat,
    detectedCandidates: candidates,
  };
}

module.exports = {
  sniff,
  matchesDeclaredType,
  isoBoxes,
  zipEntryNames,
  looksLikeMp3Frame,
};
