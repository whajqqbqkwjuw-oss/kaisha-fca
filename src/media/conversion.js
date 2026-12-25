'use strict';

/**
 * @module media/conversion
 * @description Explicit, opt-in format conversion.
 *
 * The pipeline never converts automatically: a file is sent in the format it
 * arrived in. Conversion happens only when a caller asks for it
 * (`convert(...)` or `prepare(source, { convert: 'jpeg' })`), and only when a
 * real converter is installed.
 *
 * Converter discovery order:
 *   1. `FFMPEG_PATH` environment variable (must point at an executable);
 *   2. `ffmpeg` on `PATH` (audio, video and most images);
 *   3. `magick` / `convert` (ImageMagick, images only).
 *
 * If no converter is available the call fails with `UnsupportedFormatError`
 * that names the missing tool — it never pretends a conversion happened.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { UnsupportedFormatError, MediaError, MediaValidationError } = require('../errors');
const { FORMATS } = require('./mime');
const { sniff } = require('./detect');
const { formatBytes } = require('./validate');

const CONVERTER_CACHE = new Map();

const IMAGE_FORMATS = new Set(['jpeg', 'png', 'gif', 'webp', 'bmp', 'tiff', 'avif']);

/**
 * Checks whether an executable can be started.
 *
 * @param {string} command
 * @param {string[]} args
 * @returns {boolean}
 */
function executableWorks(command, args) {
  try {
    const result = spawnSync(command, args, { timeout: 5000, stdio: 'ignore' });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Finds an available converter. Results are cached per process.
 *
 * @param {object} [options={}]
 * @param {string} [options.ffmpegPath]  Explicit ffmpeg/ffprobe-compatible binary.
 * @returns {{ tool: 'ffmpeg'|'magick'|'convert', path: string }|null}
 */
function findConverter({ ffmpegPath } = {}) {
  const explicit = ffmpegPath || process.env.FFMPEG_PATH;
  const cacheKey = explicit ? `ffmpeg:${explicit}` : 'auto';
  if (CONVERTER_CACHE.has(cacheKey)) return CONVERTER_CACHE.get(cacheKey);

  let found = null;
  if (explicit) {
    if (executableWorks(explicit, ['-version'])) found = { tool: 'ffmpeg', path: explicit };
  } else {
    if (executableWorks('ffmpeg', ['-version'])) {
      found = { tool: 'ffmpeg', path: 'ffmpeg' };
    } else if (executableWorks('magick', ['-version'])) {
      found = { tool: 'magick', path: 'magick' };
    } else if (executableWorks('convert', ['-version'])) {
      found = { tool: 'convert', path: 'convert' };
    }
  }

  CONVERTER_CACHE.set(cacheKey, found);
  return found;
}

function buildFfmpegArgs(inputPath, outputPath, targetFormat) {
  const base = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputPath];

  switch (targetFormat) {
    case 'jpeg':
      return [...base, '-frames:v', '1', '-q:v', '2', outputPath];
    case 'png':
      return [...base, '-frames:v', '1', outputPath];
    case 'webp':
      return [...base, '-frames:v', '1', '-quality', '90', outputPath];
    case 'gif':
      return [...base, '-an', outputPath];
    case 'mp4':
      return [...base, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', outputPath];
    case 'webm':
      return [...base, '-c:v', 'libvpx-vp9', '-c:a', 'libopus', outputPath];
    case 'mov':
      return [...base, '-c:v', 'libx264', '-c:a', 'aac', outputPath];
    case 'mp3':
      return [...base, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outputPath];
    case 'wav':
      return [...base, '-vn', '-c:a', 'pcm_s16le', outputPath];
    case 'ogg':
      return [...base, '-vn', '-c:a', 'libvorbis', outputPath];
    case 'opus':
      return [...base, '-vn', '-c:a', 'libopus', outputPath];
    case 'm4a':
      return [...base, '-vn', '-c:a', 'aac', outputPath];
    case 'flac':
      return [...base, '-vn', '-c:a', 'flac', outputPath];
    case 'aac':
      return [...base, '-vn', '-c:a', 'aac', outputPath];
    default:
      return [...base, outputPath];
  }
}

function buildMagickArgs(inputPath, outputPath, targetFormat) {
  const depth = targetFormat === 'png' ? ['-depth', '8'] : [];
  return [inputPath, ...depth, `${targetFormat}:${outputPath}`];
}

/**
 * Runs a child process with a timeout, resolving with stderr text.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
function run(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new MediaError(`Conversion timed out after ${timeoutMs} ms`, 'MEDIA_CONVERSION_TIMEOUT'));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new MediaError(`Could not start the converter: ${err.message}`, 'MEDIA_CONVERSION_SPAWN', { cause: err }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new MediaError(`Converter exited with code ${code}: ${stderr.trim().slice(0, 300)}`, 'MEDIA_CONVERSION_FAILED'));
    });
  });
}

/**
 * Converts a buffer to another format using the available converter.
 *
 * @param {Buffer} buffer
 * @param {object} options
 * @param {string} options.to                     Target format id (`jpeg`, `mp4`, `mp3`, …).
 * @param {string} [options.from]                 Source format id (detected when omitted).
 * @param {import('./cleanup').TempStore} options.store
 * @param {string} [options.ffmpegPath]
 * @param {number} [options.timeoutMs=120000]
 * @param {number} [options.maxBytes]             Guard on the output size.
 * @returns {Promise<{ buffer: Buffer, from: string, to: string, mimeType: string, inputSize: number, outputSize: number }>}
 */
async function convertBuffer(buffer, options) {
  const {
    to, store, ffmpegPath, timeoutMs = 120_000, maxBytes = 25 * 1024 * 1024,
  } = options;

  const target = FORMATS[to];
  if (!target) {
    throw new UnsupportedFormatError(
      `Unknown conversion target "${to}"`,
      { format: to, supported: Object.keys(FORMATS) },
    );
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new MediaValidationError('conversion requires a non-empty Buffer', { field: 'buffer', reason: 'MEDIA_EMPTY' });
  }

  const detected = sniff(buffer);
  const from = options.from || detected.format || (detected.candidates || [])[0] || 'unknown';
  if (from === target.format) {
    return {
      buffer,
      from,
      to: target.format,
      mimeType: target.mime,
      inputSize: buffer.length,
      outputSize: buffer.length,
    };
  }

  const converter = findConverter({ ffmpegPath });
  if (!converter) {
    throw new UnsupportedFormatError(
      `Converting ${from} → ${target.format} requires ffmpeg or ImageMagick, and neither is installed. ` +
      'Install ffmpeg (https://ffmpeg.org) and retry, or send the file in its original format.',
      { format: from, category: target.category },
    );
  }
  if (converter.tool !== 'ffmpeg' && !IMAGE_FORMATS.has(target.format)) {
    throw new UnsupportedFormatError(
      `ImageMagick can only convert images, not ${target.format}. Install ffmpeg for audio/video conversion.`,
      { format: target.format, category: target.category },
    );
  }

  const inputPath = store.createPath(`convert-in-${from}`);
  const outputPath = store.createPath(`convert-out-${target.format}`);
  store.track(inputPath);
  store.track(outputPath);

  try {
    fs.writeFileSync(inputPath, buffer, { mode: 0o600 });

    const args = converter.tool === 'ffmpeg'
      ? buildFfmpegArgs(inputPath, outputPath, target.format)
      : buildMagickArgs(inputPath, outputPath, target.format);

    await run(converter.path, args, timeoutMs);

    let stat;
    try {
      stat = fs.statSync(outputPath);
    } catch {
      throw new MediaError('The converter produced no output file', 'MEDIA_CONVERSION_NO_OUTPUT');
    }
    if (stat.size === 0) {
      throw new MediaError('The converter produced an empty file', 'MEDIA_CONVERSION_EMPTY');
    }
    if (stat.size > maxBytes) {
      throw new MediaValidationError(
        `The converted file is ${formatBytes(stat.size)}, above the ${formatBytes(maxBytes)} limit`,
        { field: 'size', reason: 'MEDIA_TOO_LARGE' },
      );
    }

    const output = fs.readFileSync(outputPath);
    const verified = sniff(output);
    const verifiedFormats = verified.format ? [verified.format] : verified.candidates;
    if (!verifiedFormats.includes(target.format)) {
      throw new MediaError(
        `The converter reported success but the output is ${verifiedFormats.join('/') || 'unrecognised'}, not ${target.format}`,
        'MEDIA_CONVERSION_MISMATCH',
      );
    }

    return {
      buffer: output,
      from,
      to: target.format,
      mimeType: target.mime,
      inputSize: buffer.length,
      outputSize: output.length,
      converter: converter.tool,
    };
  } finally {
    store.release(inputPath);
    store.release(outputPath);
  }
}

/**
 * Describes the conversion support available in this process.
 *
 * @returns {{ available: boolean, tool: string|null, path: string|null, targets: string[] }}
 */
function conversionSupport() {
  const converter = findConverter();
  return {
    available: Boolean(converter),
    tool: converter ? converter.tool : null,
    path: converter ? converter.path : null,
    targets: converter
      ? (converter.tool === 'ffmpeg' ? Object.keys(FORMATS) : [...IMAGE_FORMATS])
      : [],
  };
}

/**
 * Resets the cached converter lookup (used by tests).
 */
function resetConverterCache() {
  CONVERTER_CACHE.clear();
}

module.exports = {
  convertBuffer,
  findConverter,
  conversionSupport,
  resetConverterCache,
  buildFfmpegArgs,
  buildMagickArgs,
  IMAGE_FORMATS,
};
