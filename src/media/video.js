'use strict';

/**
 * @module media/video
 * @description Structural inspection of video files: duration, dimensions and
 * track layout, read from the container itself.
 *
 * Supported: ISO base media files (MP4, MOV, M4V, 3GP) via `moov`/`tkhd`/
 * `hdlr`/`mdhd`; Matroska/WebM via EBML `Info`/`Tracks`; MPEG program streams
 * and MPEG-TS via packet structure. Anything the container does not record is
 * reported as `null` rather than guessed.
 */

const { readMvhd } = require('./audio');

/**
 * @typedef {object} VideoInfo
 * @property {number|null} durationMs
 * @property {number|null} width
 * @property {number|null} height
 * @property {string|null} videoCodec
 * @property {string|null} audioCodec
 * @property {number}      tracks
 * @property {string}      format
 */

function baseInfo(format) {
  return {
    format,
    durationMs: null,
    width: null,
    height: null,
    videoCodec: null,
    audioCodec: null,
    tracks: 0,
  };
}

function readUInt32BE(buffer, offset) {
  return buffer.length >= offset + 4 ? buffer.readUInt32BE(offset) : null;
}

function readUInt16BE(buffer, offset) {
  return buffer.length >= offset + 2 ? buffer.readUInt16BE(offset) : null;
}

/**
 * Iterates the boxes directly inside [start, end).
 *
 * @param {Buffer} buffer
 * @param {number} start
 * @param {number} end
 * @returns {Array<{ type: string, start: number, payload: number, end: number }>}
 */
function walkBoxes(buffer, start, end) {
  const boxes = [];
  let offset = start;
  const limit = Math.min(end, buffer.length);
  while (offset + 8 <= limit) {
    const size = readUInt32BE(buffer, offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (!size || size < 8 || !/^[\x20-\x7e]{4}$/.test(type)) break;
    const boxEnd = Math.min(offset + size, limit);
    boxes.push({ type, start: offset, payload: offset + 8, end: boxEnd });
    offset = boxEnd;
  }
  return boxes;
}

function findBox(buffer, start, end, type) {
  const boxes = walkBoxes(buffer, start, end);
  return boxes.find((box) => box.type === type) || null;
}

const VIDEO_CODECS = {
  avc1: 'h264', avc3: 'h264', hev1: 'hevc', hvc1: 'hevc', vp08: 'vp8', vp09: 'vp9',
  av01: 'av1', mp4v: 'mpeg4', s263: 'h263', mjpa: 'motion-jpeg',
};

const AUDIO_CODECS = {
  mp4a: 'aac', 'ac-3': 'ac3', 'ec-3': 'eac3', Opus: 'opus', 'alac': 'alac',
  'samr': 'amr', 'sowt': 'pcm', 'twos': 'pcm',
};

function isobmffInfo(buffer) {
  const info = baseInfo('mp4');
  const moov = findBox(buffer, 0, buffer.length, 'moov');
  if (!moov) {
    info.durationMs = (() => {
      const mvhd = readMvhd(buffer);
      return mvhd && mvhd.timescale && mvhd.duration
        ? Math.round((mvhd.duration / mvhd.timescale) * 1000)
        : null;
    })();
    return info;
  }

  const mvhd = readMvhd(buffer);
  if (mvhd && mvhd.timescale && mvhd.duration) {
    info.durationMs = Math.round((mvhd.duration / mvhd.timescale) * 1000);
  }

  let bestWidth = null;
  let bestHeight = null;

  for (const trak of walkBoxes(buffer, moov.payload, moov.end).filter((box) => box.type === 'trak')) {
    const tkhd = walkBoxes(buffer, trak.payload, trak.end).find((box) => box.type === 'tkhd');
    const mdia = walkBoxes(buffer, trak.payload, trak.end).find((box) => box.type === 'mdia');
    let handler = null;
    let codec = null;

    if (mdia) {
      const hdlr = walkBoxes(buffer, mdia.payload, mdia.end).find((box) => box.type === 'hdlr');
      if (hdlr) handler = buffer.toString('latin1', hdlr.payload + 8, hdlr.payload + 12);

      const stbl = findDeep(buffer, mdia.payload, mdia.end, 'stsd');
      if (stbl) {
        // stsd payload: version/flags (4) + entry_count (4) + entry size (4) + fourcc.
        const entryType = buffer.toString('latin1', stbl.payload + 12, stbl.payload + 16);
        if (handler === 'vide' && VIDEO_CODECS[entryType]) codec = VIDEO_CODECS[entryType];
        if (handler === 'soun' && AUDIO_CODECS[entryType]) codec = AUDIO_CODECS[entryType];
      }
    }

    if (!tkhd) continue;
    const version = buffer[tkhd.payload];
    const widthOffset = tkhd.payload + (version === 1 ? 88 : 76);
    const heightOffset = tkhd.payload + (version === 1 ? 92 : 80);
    const rawWidth = readUInt32BE(buffer, widthOffset);
    const rawHeight = readUInt32BE(buffer, heightOffset);
    // 16.16 fixed point.
    const width = rawWidth === null ? null : Math.round(rawWidth / 65536);
    const height = rawHeight === null ? null : Math.round(rawHeight / 65536);

    info.tracks += 1;
    if (handler === 'vide') {
      info.videoCodec = info.videoCodec || codec;
      if (width && height && (!bestWidth || width * height > bestWidth * bestHeight)) {
        bestWidth = width;
        bestHeight = height;
      }
    } else if (handler === 'soun') {
      info.audioCodec = info.audioCodec || codec;
    }
  }

  info.width = bestWidth;
  info.height = bestHeight;
  if (!info.tracks) info.tracks = walkBoxes(buffer, moov.payload, moov.end).filter((b) => b.type === 'trak').length;
  return info;
}

/** Finds a box at any depth below [start, end). */
function findDeep(buffer, start, end, type) {
  const boxes = walkBoxes(buffer, start, end);
  for (const box of boxes) {
    if (box.type === type) return box;
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'dinf'].includes(box.type)) {
      const nested = findDeep(buffer, box.payload, box.end, type);
      if (nested) return nested;
    }
  }
  return null;
}

// ─── EBML (WebM / Matroska) ─────────────────────────────────────────────────

function readVint(buffer, offset, isId) {
  if (offset >= buffer.length) return null;
  const first = buffer[offset];
  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buffer.length) return null;

  let value = isId ? first : first & (mask - 1);
  for (let i = 1; i < length; i++) {
    value = value * 256 + buffer[offset + i];
  }
  return { value, length };
}

function readElement(buffer, offset) {
  const id = readVint(buffer, offset, true);
  if (!id) return null;
  const size = readVint(buffer, offset + id.length, false);
  if (!size) return null;
  const payload = offset + id.length + size.length;
  // Unknown size (all bits set) means the element extends to its parent's end.
  const unknown = size.value === 2 ** (7 * size.length) - 1;
  return {
    id: id.value,
    payload,
    size: unknown ? null : size.value,
    end: unknown ? null : payload + size.value,
    headerLength: id.length + size.length,
  };
}

function ebmlChildren(buffer, start, end, wanted) {
  const found = [];
  let offset = start;
  const limit = Math.min(end, buffer.length);
  while (offset < limit) {
    const element = readElement(buffer, offset);
    if (!element || element.payload > limit) break;
    const elementEnd = element.end === null ? limit : element.end;
    if (wanted.includes(element.id)) found.push({ ...element, end: elementEnd });
    offset = elementEnd;
    if (elementEnd <= offset - 1) break;
  }
  return found;
}

function readUnsigned(buffer, element) {
  let value = 0;
  for (let i = 0; i < element.end - element.payload; i++) {
    value = value * 256 + buffer[element.payload + i];
  }
  return value;
}

function readFloat(buffer, element) {
  const length = element.end - element.payload;
  if (length === 4) return buffer.readFloatBE(element.payload);
  if (length === 8) return buffer.readDoubleBE(element.payload);
  return null;
}

const EBML_ID = {
  SEGMENT: 0x18538067,
  INFO: 0x1549a966,
  TIMECODE_SCALE: 0x2ad7b1,
  DURATION: 0x4489,
  TRACKS: 0x1654ae6b,
  TRACK_ENTRY: 0xae,
  TRACK_TYPE: 0x83,
  PIXEL_WIDTH: 0xb0,
  PIXEL_HEIGHT: 0xba,
};

function ebmlInfo(buffer) {
  const info = baseInfo('webm');
  const header = readElement(buffer, 0);
  if (!header) return info;

  const segments = ebmlChildren(buffer, header.end ?? buffer.length, buffer.length, [EBML_ID.SEGMENT]);
  const segment = segments[0];
  if (!segment) return info;

  const segmentEnd = segment.end ?? buffer.length;
  let timecodeScale = 1_000_000; // Matroska default: 1 ms

  const infos = ebmlChildren(buffer, segment.payload, segmentEnd, [EBML_ID.INFO]);
  if (infos[0]) {
    const infoEnd = infos[0].end ?? segmentEnd;
    const scale = ebmlChildren(buffer, infos[0].payload, infoEnd, [EBML_ID.TIMECODE_SCALE])[0];
    const duration = ebmlChildren(buffer, infos[0].payload, infoEnd, [EBML_ID.DURATION])[0];
    if (scale) timecodeScale = readUnsigned(buffer, scale);
    if (duration) {
      const value = readFloat(buffer, duration);
      if (value !== null && timecodeScale > 0) {
        info.durationMs = Math.round((value * timecodeScale) / 1_000_000);
      }
    }
  }

  const tracksBox = ebmlChildren(buffer, segment.payload, segmentEnd, [EBML_ID.TRACKS])[0];
  if (tracksBox) {
    const entries = ebmlChildren(buffer, tracksBox.payload, tracksBox.end ?? segmentEnd, [EBML_ID.TRACK_ENTRY]);
    info.tracks = entries.length;
    for (const entry of entries) {
      const entryEnd = entry.end ?? segmentEnd;
      const type = ebmlChildren(buffer, entry.payload, entryEnd, [EBML_ID.TRACK_TYPE])[0];
      const width = ebmlChildren(buffer, entry.payload, entryEnd, [EBML_ID.PIXEL_WIDTH])[0];
      const height = ebmlChildren(buffer, entry.payload, entryEnd, [EBML_ID.PIXEL_HEIGHT])[0];
      const trackType = type ? readUnsigned(buffer, type) : null;
      if (trackType === 1) {
        if (width) info.width = readUnsigned(buffer, width) || info.width;
        if (height) info.height = readUnsigned(buffer, height) || info.height;
      }
    }
  }
  return info;
}

// ─── MPEG-TS / MPEG-PS ──────────────────────────────────────────────────────

function transportStreamInfo(buffer) {
  const info = baseInfo('ts');
  let packets = 0;
  for (let offset = 0; offset + 188 <= buffer.length; offset += 188) {
    if (buffer[offset] === 0x47) packets += 1;
  }
  info.tracks = packets > 0 ? 1 : 0;
  // No duration: a transport stream's length depends on bitrate, which the
  // container does not record in a way we can read reliably from a sample.
  return info;
}

function mpegInfo(buffer) {
  const info = baseInfo('mpeg');
  // Pack header (0x000001BA) carries the SCR, not a duration.
  let streams = 0;
  for (let offset = 0; offset + 4 < buffer.length; offset++) {
    if (buffer[offset] === 0x00 && buffer[offset + 1] === 0x00 && buffer[offset + 2] === 0x01) {
      const id = buffer[offset + 3];
      if ((id >= 0xc0 && id <= 0xdf) || (id >= 0xe0 && id <= 0xef)) streams += 1;
    }
    if (streams > 8) break;
  }
  info.tracks = streams;
  return info;
}

/**
 * Reads structural video information.
 *
 * @param {Buffer} buffer
 * @param {{ format: string }} options
 * @returns {VideoInfo}
 */
function inspectVideo(buffer, { format }) {
  let info;
  switch (format) {
    case 'mp4':
    case 'mov':
    case 'm4v':
    case '3gp':
      info = isobmffInfo(buffer);
      break;
    case 'webm':
    case 'mkv':
      info = ebmlInfo(buffer);
      break;
    case 'ts':
      info = transportStreamInfo(buffer);
      break;
    case 'mpeg':
      info = mpegInfo(buffer);
      break;
    case 'avi': {
      info = baseInfo('avi');
      // AVI stores frame counts per stream in the header ('avih'), not a
      // container duration; report what is verifiable.
      const avihAt = buffer.indexOf(Buffer.from('avih', 'latin1'));
      // 'avih' fourcc + 4-byte size, then dwWidth at payload+32 and dwHeight at +36.
      if (avihAt !== -1 && buffer.length >= avihAt + 44) {
        const payload = avihAt + 8;
        info.width = buffer.readUInt32LE(payload + 32) || null;
        info.height = buffer.readUInt32LE(payload + 36) || null;
      }
      break;
    }
    case 'wmv':
      info = baseInfo('wmv');
      break;
    default:
      info = baseInfo(format);
  }
  return { ...baseInfo(format), ...info, format };
}

module.exports = { inspectVideo, walkBoxes, findBox, findDeep };
