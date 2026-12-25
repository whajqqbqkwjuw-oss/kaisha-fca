'use strict';

/**
 * @module media/image
 * @description Structural inspection of image files: dimensions, animation and
 * container sanity, read from the image headers themselves (not from metadata
 * that a renamer could fake).
 *
 * Supported: PNG, JPEG, GIF, BMP, WebP, ICO, TIFF, HEIC/HEIF/AVIF (via the
 * ISO-BMFF `ispe` property).
 */

/**
 * @typedef {object} ImageInfo
 * @property {number|null} width
 * @property {number|null} height
 * @property {boolean}     animated
 * @property {number}      frames     Frame count when the container records it.
 * @property {boolean}     hasAlpha
 * @property {string}      format
 */

function uint32BE(buffer, offset) {
  return buffer.length >= offset + 4 ? buffer.readUInt32BE(offset) : null;
}

function uint16BE(buffer, offset) {
  return buffer.length >= offset + 2 ? buffer.readUInt16BE(offset) : null;
}

function uint16LE(buffer, offset) {
  return buffer.length >= offset + 2 ? buffer.readUInt16LE(offset) : null;
}

function int32LE(buffer, offset) {
  return buffer.length >= offset + 4 ? buffer.readInt32LE(offset) : null;
}

function pngInfo(buffer) {
  const width = uint32BE(buffer, 16);
  const height = uint32BE(buffer, 20);
  const bitDepth = buffer.length > 24 ? buffer[24] : null;
  const colourType = buffer.length > 25 ? buffer[25] : null;
  return {
    width,
    height,
    // Colour types 4 (grey+alpha) and 6 (RGBA) carry an alpha channel; tRNS is
    // also used for palette transparency in colour types 0/2/3.
    hasAlpha: colourType === 4 || colourType === 6 || buffer.includes(Buffer.from('tRNS', 'latin1')),
    animated: buffer.includes(Buffer.from('acTL', 'latin1')),
    frames: pngFrameCount(buffer),
    details: { bitDepth, colourType },
  };
}

function pngFrameCount(buffer) {
  const at = buffer.indexOf(Buffer.from('acTL', 'latin1'));
  if (at === -1) return 1;
  // acTL payload: num_frames (uint32), num_plays (uint32)
  return uint32BE(buffer, at + 4) ?? 1;
}

function jpegInfo(buffer) {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue; }
    const marker = buffer[offset + 1];
    // Standalone markers carry no length.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
      offset += marker === 0xff ? 1 : 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // EOI / start of scan
    const length = uint16BE(buffer, offset + 2);
    if (length === null || length < 2) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isSof) {
      return {
        width: uint16BE(buffer, offset + 7),
        height: uint16BE(buffer, offset + 5),
        hasAlpha: false,
        animated: false,
        frames: 1,
        details: { components: buffer[offset + 9], sofMarker: `0x${marker.toString(16)}` },
      };
    }
    offset += 2 + length;
  }
  return { width: null, height: null, hasAlpha: false, animated: false, frames: 1, details: {} };
}

function gifInfo(buffer) {
  const width = uint16LE(buffer, 6);
  const height = uint16LE(buffer, 8);
  // Count image descriptors (0x2C) to know whether the GIF animates.
  let frames = 0;
  for (let index = 0; index + 1 < buffer.length; index++) {
    if (buffer[index] === 0x2c) frames += 1;
  }
  return {
    width,
    height,
    hasAlpha: buffer.includes(0x21) && buffer.includes(0xf9),
    animated: frames > 1 || buffer.includes(Buffer.from('NETSCAPE2.0', 'latin1')),
    frames: Math.max(frames, 1),
    details: { version: buffer.toString('latin1', 0, 6) },
  };
}

function bmpInfo(buffer) {
  const width = int32LE(buffer, 18);
  const rawHeight = int32LE(buffer, 22);
  const bitCount = uint16LE(buffer, 28);
  return {
    width: width === null ? null : Math.abs(width),
    height: rawHeight === null ? null : Math.abs(rawHeight),
    hasAlpha: bitCount === 32,
    animated: false,
    frames: 1,
    details: { bitCount },
  };
}

function webpInfo(buffer) {
  const chunk = buffer.toString('latin1', 12, 16);
  if (chunk === 'VP8X') {
    // Canvas width/height are 24-bit little-endian, stored minus one.
    const w = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
    const h = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
    const flags = buffer[20];
    return {
      width: w,
      height: h,
      hasAlpha: Boolean(flags & 0x10),
      animated: Boolean(flags & 0x02),
      frames: Boolean(flags & 0x02) ? countWebpFrames(buffer) : 1,
      details: { chunk, flags },
    };
  }
  if (chunk === 'VP8 ') {
    // Lossy bitstream: 3-byte frame tag, then 3-byte start code, then 16-bit dims.
    const w = uint16LE(buffer, 26);
    const h = uint16LE(buffer, 28);
    return { width: w === null ? null : w & 0x3fff, height: h === null ? null : h & 0x3fff, hasAlpha: false, animated: false, frames: 1, details: { chunk } };
  }
  if (chunk === 'VP8L') {
    const bits = uint32LE(buffer, 21);
    if (bits === null) return { width: null, height: null, hasAlpha: false, animated: false, frames: 1, details: { chunk } };
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
      hasAlpha: true,
      animated: false,
      frames: 1,
      details: { chunk },
    };
  }
  return { width: null, height: null, hasAlpha: false, animated: false, frames: 1, details: { chunk } };
}

function uint32LE(buffer, offset) {
  return buffer.length >= offset + 4 ? buffer.readUInt32LE(offset) : null;
}

function countWebpFrames(buffer) {
  let frames = 0;
  const needle = Buffer.from('ANMF', 'latin1');
  let at = buffer.indexOf(needle);
  while (at !== -1) {
    frames += 1;
    at = buffer.indexOf(needle, at + 4);
  }
  return Math.max(frames, 1);
}

function icoInfo(buffer) {
  // First directory entry: width/height bytes (0 means 256).
  const w = buffer.length > 6 ? buffer[6] : null;
  const h = buffer.length > 7 ? buffer[7] : null;
  return {
    width: w === null ? null : w === 0 ? 256 : w,
    height: h === null ? null : h === 0 ? 256 : h,
    hasAlpha: true,
    animated: false,
    frames: 1,
    details: { images: uint16LE(buffer, 4) },
  };
}

function tiffInfo(buffer) {
  const little = buffer.toString('latin1', 0, 2) === 'II';
  const u16 = (offset) => (buffer.length >= offset + 2 ? (little ? buffer.readUInt16LE(offset) : buffer.readUInt16BE(offset)) : null);
  const u32 = (offset) => (buffer.length >= offset + 4 ? (little ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset)) : null);

  const ifdOffset = u32(4);
  if (ifdOffset === null || ifdOffset + 2 > buffer.length) {
    return { width: null, height: null, hasAlpha: false, animated: false, frames: 1, details: {} };
  }
  const entries = u16(ifdOffset) ?? 0;
  let width = null;
  let height = null;
  for (let i = 0; i < entries; i++) {
    const entry = ifdOffset + 2 + i * 12;
    if (entry + 12 > buffer.length) break;
    const tag = u16(entry);
    const type = u16(entry + 2);
    const value = type === 3 ? u16(entry + 8) : u32(entry + 8);
    if (tag === 256) width = value;
    if (tag === 257) height = value;
  }
  return { width, height, hasAlpha: false, animated: false, frames: 1, details: {} };
}

function heifInfo(buffer) {
  // `ispe` (image spatial extents) lives in meta > iprp > ipco.
  const at = buffer.indexOf(Buffer.from('ispe', 'latin1'));
  if (at === -1) return { width: null, height: null, hasAlpha: false, animated: false, frames: 1, details: {} };
  return {
    width: uint32BE(buffer, at + 8),
    height: uint32BE(buffer, at + 12),
    hasAlpha: buffer.includes(Buffer.from('auxC', 'latin1')),
    animated: buffer.includes(Buffer.from('avis', 'latin1')),
    frames: 1,
    details: {},
  };
}

/**
 * Reads structural image information.
 *
 * @param {Buffer} buffer
 * @param {{ format: string }} options
 * @returns {ImageInfo}
 */
function inspectImage(buffer, { format }) {
  const readers = {
    png: pngInfo,
    jpeg: jpegInfo,
    gif: gifInfo,
    bmp: bmpInfo,
    webp: webpInfo,
    ico: icoInfo,
    tiff: tiffInfo,
    heic: heifInfo,
    heif: heifInfo,
    avif: heifInfo,
  };
  const reader = readers[format];
  if (!reader) {
    return { width: null, height: null, animated: false, frames: 1, hasAlpha: false, format, details: {} };
  }
  const info = reader(buffer);
  return {
    format,
    width: info.width ?? null,
    height: info.height ?? null,
    animated: Boolean(info.animated),
    frames: info.frames ?? 1,
    hasAlpha: Boolean(info.hasAlpha),
    details: info.details || {},
  };
}

/**
 * Checks image dimensions and frame count against limits.
 *
 * @param {ImageInfo} info
 * @param {{ maxWidth?: number, maxHeight?: number, maxPixels?: number }} [limits={}]
 * @returns {string[]} Human-readable problems (empty when the image is within limits).
 */
function imageProblems(info, limits = {}) {
  const problems = [];
  const { maxWidth = 65_535, maxHeight = 65_535, maxPixels = 100_000_000 } = limits;

  if (info.width === null || info.height === null) {
    problems.push('image dimensions could not be read from the file header');
    return problems;
  }
  if (info.width <= 0 || info.height <= 0) {
    problems.push(`invalid image dimensions ${info.width}x${info.height}`);
  }
  if (info.width > maxWidth || info.height > maxHeight) {
    problems.push(`image ${info.width}x${info.height} exceeds the ${maxWidth}x${maxHeight} limit`);
  }
  if (info.width * info.height > maxPixels) {
    problems.push(`image holds ${info.width * info.height} pixels, above the ${maxPixels} limit`);
  }
  return problems;
}

module.exports = { inspectImage, imageProblems };
