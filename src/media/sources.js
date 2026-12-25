'use strict';

/**
 * @module media/sources
 * @description Turns every accepted input into one uniform, inspectable media
 * source: a local path, a Buffer, a readable stream, or an http(s) URL.
 *
 * Large inputs are streamed to a temporary file instead of being buffered:
 *
 *   - a stream is piped to disk while its byte count is enforced;
 *   - a URL is downloaded with a connect/total timeout, a redirect limit and a
 *     hard byte cap (`content-length` is checked before the body is read);
 *   - a Buffer larger than `memoryThreshold` is written to disk once.
 *
 * Buffers at or below the threshold stay in memory. In both cases the pointer
 * returned to the caller exposes `readAll()` (bounded, for structure checks),
 * `openStream()` (for the upload) and `cleanup()`.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const { MediaValidationError, MediaError } = require('../errors');
const { formatBytes } = require('./validate');

const DEFAULTS = Object.freeze({
  maxBytes: 25 * 1024 * 1024,
  memoryThreshold: 8 * 1024 * 1024,
  redirectLimit: 3,
  connectTimeoutMs: 10_000,
  totalTimeoutMs: 120_000,
});

/**
 * @typedef {object} MediaPointer
 * @property {string|null} path       On-disk path, or null when held in memory.
 * @property {Buffer|null} buffer     In-memory bytes, or null when spooled.
 * @property {string}      filename
 * @property {string}      mimeType   Declared MIME type ('' when not declared).
 * @property {number}      size       Byte length.
 * @property {() => Promise<Buffer>} readAll
 * @property {() => import('stream').Readable} openStream
 * @property {() => Promise<void>} cleanup
 */

function isUrl(value) {
  return /^https?:\/\//i.test(value);
}

/** Matches any explicit URL scheme, e.g. `ftp://`, `file://`, `data:`. */
function hasUrlScheme(value) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^data:/i.test(value);
}

function filenameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const base = path.basename(parsed.pathname);
    return base && base !== '/' ? decodeURIComponent(base) : 'download';
  } catch {
    return 'download';
  }
}

/**
 * Downloads a URL to a temp file with a hard size cap.
 *
 * @param {string} url
 * @param {object} options
 * @param {import('./cleanup').TempStore} options.store
 * @param {number} options.maxBytes
 * @param {number} options.redirectLimit
 * @param {number} options.connectTimeoutMs
 * @param {number} options.totalTimeoutMs
 * @param {number} [redirectsLeft]
 * @returns {Promise<{ path: string, size: number, contentType: string }>}
 */
async function downloadToFile(url, options, redirectsLeft = options.redirectLimit) {
  const {
    store, maxBytes, connectTimeoutMs, totalTimeoutMs,
  } = options;

  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      reject(new MediaError(`Invalid media URL: ${url}`, 'MEDIA_URL_INVALID', { cause: err }));
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      reject(new MediaError(`Unsupported URL scheme "${parsed.protocol}" — only http(s) is allowed`, 'MEDIA_URL_SCHEME'));
      return;
    }
    if (parsed.username || parsed.password) {
      reject(new MediaError('Media URLs must not embed credentials', 'MEDIA_URL_CREDENTIALS'));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let totalTimer = null;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      reject(error);
    };

    const req = client.get(
      parsed,
      {
        headers: {
          'user-agent': 'KaishaFCA/1.2 (+https://github.com/whajqqbqkwjuw-oss/kaisha-fca)',
          accept: '*/*',
        },
        timeout: connectTimeoutMs,
      },
      (res) => {
        if (settled) { res.destroy(); return; }

        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          settled = true;
          if (totalTimer) clearTimeout(totalTimer);
          if (redirectsLeft <= 0) {
            reject(new MediaError('Too many redirects while fetching media', 'MEDIA_URL_REDIRECTS'));
            return;
          }
          const next = new URL(res.headers.location, parsed).toString();
          downloadToFile(next, options, redirectsLeft - 1).then(resolve, reject);
          return;
        }

        if (res.statusCode !== 200) {
          res.resume();
          fail(new MediaError(
            `Downloading the media URL failed with HTTP ${res.statusCode}`,
            'MEDIA_URL_HTTP',
          ));
          return;
        }

        const declared = Number(res.headers['content-length']);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          fail(new MediaValidationError(
            `The remote file is ${formatBytes(declared)}, above the ${formatBytes(maxBytes)} limit`,
            { field: 'size', reason: 'MEDIA_TOO_LARGE' },
          ));
          return;
        }

        const filePath = store.createPath('download');
        store.track(filePath);
        const out = fs.createWriteStream(filePath, { mode: 0o600 });
        let received = 0;

        res.on('data', (chunk) => {
          received += chunk.length;
          if (received > maxBytes) {
            res.destroy();
            out.destroy();
            store.release(filePath);
            fail(new MediaValidationError(
              `The remote file exceeded the ${formatBytes(maxBytes)} limit while downloading`,
              { field: 'size', reason: 'MEDIA_TOO_LARGE' },
            ));
          }
        });

        pipeline(res, out)
          .then(() => {
            if (settled) return;
            settled = true;
            if (totalTimer) clearTimeout(totalTimer);
            resolve({ path: filePath, size: received, contentType: res.headers['content-type'] || '' });
          })
          .catch((err) => {
            store.release(filePath);
            fail(new MediaError(`Downloading the media URL failed: ${err.message}`, 'MEDIA_URL_STREAM', { cause: err }));
          });
      },
    );

    totalTimer = setTimeout(() => {
      req.destroy(new Error('total timeout'));
    }, totalTimeoutMs);
    if (typeof totalTimer.unref === 'function') totalTimer.unref();

    req.on('timeout', () => req.destroy(new Error(`connect timeout after ${connectTimeoutMs} ms`)));
    req.on('error', (err) => {
      fail(new MediaError(`Downloading the media URL failed: ${err.message}`, 'MEDIA_URL_NETWORK', { cause: err }));
    });
  });
}

/**
 * Streams a Readable to a temp file, enforcing `maxBytes` as it goes.
 *
 * @param {import('stream').Readable} stream
 * @param {object} options
 * @param {import('./cleanup').TempStore} options.store
 * @param {number} options.maxBytes
 * @returns {Promise<{ path: string, size: number }>}
 */
async function spoolStream(stream, { store, maxBytes }) {
  if (!stream || typeof stream.pipe !== 'function') {
    throw new MediaError('The provided stream is not a readable stream', 'MEDIA_SOURCE_INVALID');
  }
  const filePath = store.createPath('stream');
  store.track(filePath);
  const out = fs.createWriteStream(filePath, { mode: 0o600 });
  let received = 0;

  const counter = new (require('node:stream').Transform)({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new MediaValidationError(
          `The stream exceeded the ${formatBytes(maxBytes)} limit`,
          { field: 'size', reason: 'MEDIA_TOO_LARGE' },
        ));
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(stream, counter, out);
  } catch (err) {
    store.release(filePath);
    if (err instanceof MediaValidationError) throw err;
    throw new MediaError(`Reading the media stream failed: ${err.message}`, 'MEDIA_SOURCE_STREAM', { cause: err });
  }
  return { path: filePath, size: received };
}

/**
 * Resolves any accepted input into a {@link MediaPointer}.
 *
 * Accepted forms:
 * - `'/path/to/file.png'` — local path
 * - `Buffer` — raw bytes
 * - `Readable` — stream
 * - `'https://…/file.png'` — remote URL
 * - `{ path | buffer | stream | url, filename?, mimeType? }`
 *
 * @param {string|Buffer|import('stream').Readable|object} input
 * @param {object} options
 * @param {import('./cleanup').TempStore} options.store
 * @param {object} [options.limits]
 * @returns {Promise<MediaPointer>}
 */
async function resolveSource(input, { store, limits = {} }) {
  const options = { ...DEFAULTS, ...limits };
  const maxBytes = options.maxBytes;

  let kind;
  let value = input;
  let filename = '';
  let mimeType = '';

  if (typeof input === 'string') {
    if (isUrl(input)) {
      kind = 'url';
      filename = filenameFromUrl(input);
    } else if (hasUrlScheme(input)) {
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(input)[1].toLowerCase();
      throw new MediaError(
        `Unsupported media URL scheme "${scheme}" — only http and https are fetched`,
        'MEDIA_URL_SCHEME',
      );
    } else {
      kind = 'path';
      filename = path.basename(input);
    }
  } else if (Buffer.isBuffer(input)) {
    kind = 'buffer';
  } else if (input instanceof Readable) {
    kind = 'stream';
  } else if (input && typeof input === 'object') {
    mimeType = typeof input.mimeType === 'string' ? input.mimeType : '';
    if (typeof input.path === 'string') { kind = 'path'; filename = path.basename(input.path); }
    else if (typeof input.url === 'string') { kind = 'url'; filename = filenameFromUrl(input.url); }
    else if (Buffer.isBuffer(input.buffer)) kind = 'buffer';
    else if (input.data instanceof Readable) kind = 'stream';
    else if (input.stream instanceof Readable) kind = 'stream';
    else throw new TypeError('Media source must provide path, url, buffer or stream');
    if (input.filename) filename = String(input.filename);
    if (!filename && input.path) filename = path.basename(input.path);
  } else {
    throw new TypeError('Media source must be a path, URL, Buffer, Readable stream or { path|url|buffer|stream }');
  }

  let filePath = null;
  let buffer = null;
  let size = 0;

  if (kind === 'path') {
    const resolved = path.resolve(input && typeof input === 'object' ? input.path : input);
    let stat;
    try {
      stat = fs.statSync(resolved);
    } catch (err) {
      throw new MediaError(`Media file not found: ${resolved}`, 'MEDIA_SOURCE_NOT_FOUND', { cause: err });
    }
    if (!stat.isFile()) {
      throw new MediaError(`Media source is not a regular file: ${resolved}`, 'MEDIA_SOURCE_NOT_FILE');
    }
    if (stat.size === 0) {
      throw new MediaValidationError(`The file is empty (0 bytes): ${resolved}`, { field: 'size', reason: 'MEDIA_EMPTY' });
    }
    if (stat.size > maxBytes) {
      throw new MediaValidationError(
        `The file is ${formatBytes(stat.size)}, above the ${formatBytes(maxBytes)} limit`,
        { field: 'size', reason: 'MEDIA_TOO_LARGE' },
      );
    }
    filePath = resolved;
    size = stat.size;
    if (!filename) filename = path.basename(resolved);
  } else if (kind === 'buffer') {
    buffer = input && typeof input === 'object' && !Buffer.isBuffer(input) ? input.buffer : input;
    size = buffer.length;
    if (size === 0) {
      throw new MediaValidationError('The buffer is empty (0 bytes)', { field: 'size', reason: 'MEDIA_EMPTY' });
    }
    if (size > maxBytes) {
      throw new MediaValidationError(
        `The buffer is ${formatBytes(size)}, above the ${formatBytes(maxBytes)} limit`,
        { field: 'size', reason: 'MEDIA_TOO_LARGE' },
      );
    }
    if (size > options.memoryThreshold) {
      filePath = store.createPath('buffer');
      store.track(filePath);
      fs.writeFileSync(filePath, buffer, { mode: 0o600 });
      buffer = null;
    }
  } else if (kind === 'stream') {
    const stream = input instanceof Readable ? input : (input.stream || input.data);
    const spooled = await spoolStream(stream, { store, maxBytes });
    filePath = spooled.path;
    size = spooled.size;
    if (size === 0) {
      store.release(filePath);
      throw new MediaValidationError('The stream produced no data', { field: 'size', reason: 'MEDIA_EMPTY' });
    }
  } else if (kind === 'url') {
    const url = typeof input === 'string' ? input : input.url;
    const downloaded = await downloadToFile(url, { store, maxBytes, ...options });
    filePath = downloaded.path;
    size = downloaded.size;
    if (!mimeType && downloaded.contentType) mimeType = downloaded.contentType.split(';')[0];
    if (size === 0) {
      store.release(filePath);
      throw new MediaValidationError('The remote file is empty (0 bytes)', { field: 'size', reason: 'MEDIA_EMPTY' });
    }
  }

  if (!filename) filename = 'media';

  const pointer = {
    path: filePath,
    buffer,
    filename,
    mimeType,
    size,
    async readAll() {
      if (pointer.buffer) return pointer.buffer;
      return fs.promises.readFile(pointer.path);
    },
    // `owned` is false for a caller-supplied path: that file belongs to the
    // application and must never be deleted by cleanup.
    owned: Boolean(filePath && kind !== 'path'),
    openStream() {
      if (pointer.buffer) return Readable.from(pointer.buffer);
      return fs.createReadStream(pointer.path);
    },
    async cleanup() {
      if (pointer.owned && pointer.path && store) store.release(pointer.path);
      pointer.path = null;
      pointer.buffer = null;
    },
  };
  return pointer;
}

module.exports = {
  resolveSource,
  downloadToFile,
  spoolStream,
  isUrl,
  hasUrlScheme,
  filenameFromUrl,
  DEFAULTS,
};
