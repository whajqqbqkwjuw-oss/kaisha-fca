'use strict';

/**
 * @module media/upload
 * @description Streaming upload of validated media to Facebook's Messenger
 * upload endpoint.
 *
 * Guarantees this module enforces:
 * - the file body is streamed from disk/memory, never concatenated into one
 *   giant Buffer (a 25 MiB video does not double in memory);
 * - `content-length` is calculated before the request so the server cannot hang
 *   waiting for bytes that never arrive;
 * - transient failures (network error, 5xx, 429) are retried with exponential
 *   backoff, bounded by `maxAttempts`; 4xx rejections are not retried;
 * - an upload is **never** reported as successful without an attachment ID;
 * - the attachment ID must be for the category that was uploaded (an image
 *   upload that answers with a `video_id` is a failure, not a success);
 * - temporary files are released even when the upload fails.
 */

const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const { UploadError } = require('../errors');
const { formatBytes } = require('./validate');

const UPLOAD_URL = 'https://upload.facebook.com/ajax/mercury/upload.php';
const UPLOAD_FIELD = 'upload_1024';

const ID_FIELDS = Object.freeze({
  image: ['image_id', 'imageId', 'gif_id', 'gifId'],
  video: ['video_id', 'videoId'],
  audio: ['audio_id', 'audioId'],
  file: ['file_id', 'fileId'],
});

const DEFAULTS = Object.freeze({
  maxAttempts: 3,
  retryDelayMs: 500,
  timeoutMs: 120_000,
  onProgress: null,
});

function sleep(ms) {
  // Deliberately NOT unref'd: a caller awaiting a retry must keep the process
  // alive for the bounded backoff, otherwise the promise could be abandoned if
  // nothing else holds the event loop open.
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateBoundary() {
  return `----KaishaFCAFormBoundary${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

function textLength(value) {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * Builds the multipart preamble (text fields + file part header) and epilogue.
 *
 * @param {Record<string,string>} fields
 * @param {string} boundary
 * @param {string} filename
 * @param {string} mimeType
 * @returns {{ preamble: Buffer, epilogue: Buffer }}
 */
function buildMultipartFrame(fields, boundary, filename, mimeType) {
  const CRLF = '\r\n';
  const safeName = String(filename).replace(/["\r\n]/g, '_');
  let head = '';
  for (const [name, value] of Object.entries(fields)) {
    head += `--${boundary}${CRLF}`;
    head += `Content-Disposition: form-data; name="${name}"${CRLF}${CRLF}`;
    head += `${value}${CRLF}`;
  }
  head += `--${boundary}${CRLF}`;
  head += `Content-Disposition: form-data; name="${UPLOAD_FIELD}"; filename="${safeName}"${CRLF}`;
  head += `Content-Type: ${mimeType}${CRLF}${CRLF}`;
  const epilogue = `${CRLF}--${boundary}--${CRLF}`;

  return {
    preamble: Buffer.from(head, 'utf8'),
    epilogue: Buffer.from(epilogue, 'utf8'),
  };
}

/**
 * Streams the multipart body without buffering the file.
 *
 * @param {{ preambleBuffer: Buffer, epilogueBuffer: Buffer, fileStream: import('stream').Readable, total: number, onBytes: (n: number) => void }} options
 * @returns {import('stream').Readable}
 */
function createMultipartStream({ preambleBuffer, epilogueBuffer, fileStream, onBytes }) {
  return Readable.from((async function* generate() {
    yield preambleBuffer;
    onBytes(preambleBuffer.length);
    for await (const chunk of fileStream) {
      onBytes(chunk.length);
      yield chunk;
    }
    yield epilogueBuffer;
    onBytes(epilogueBuffer.length);
  })());
}

/** Strips Facebook's JSON-hijacking prefix and parses the body. */
function parseUploadResponse(raw) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const cleaned = text.replace(/^for\s*\(\s*;\s*;\s*\)\s*;/, '').trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    // A body that is not JSON can still be valid JSON on a later line (batch).
    for (const line of cleaned.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        return JSON.parse(trimmed);
      } catch {
        // keep trying
      }
    }
    return null;
  }
}

/**
 * Extracts the attachment ID for the expected category from an upload reply.
 *
 * @param {object|null} payload
 * @param {string} category
 * @returns {{ attachmentID: string|null, mimeType: string|null, fileName: string|null, sawOtherCategory: string|null }}
 */
function extractAttachment(payload, category) {
  const metadataList = payload?.payload?.metadata
    ?? payload?.metadata
    ?? (Array.isArray(payload?.payload?.attachments) ? payload.payload.attachments : null);

  const entries = Array.isArray(metadataList) ? metadataList : [];
  const entry = entries[0] || {};
  const fields = ID_FIELDS[category] || ID_FIELDS.file;

  let attachmentID = null;
  for (const field of fields) {
    if (entry[field] !== undefined && entry[field] !== null && String(entry[field]) !== '') {
      attachmentID = String(entry[field]);
      break;
    }
  }

  let sawOtherCategory = null;
  if (!attachmentID) {
    for (const [otherCategory, otherFields] of Object.entries(ID_FIELDS)) {
      if (otherCategory === category) continue;
      for (const field of otherFields) {
        if (entry[field] !== undefined && entry[field] !== null && String(entry[field]) !== '') {
          sawOtherCategory = otherCategory;
          break;
        }
      }
      if (sawOtherCategory) break;
    }
  }

  return {
    attachmentID,
    mimeType: entry.mimeType ?? entry.mime_type ?? null,
    fileName: entry.fileName ?? entry.filename ?? entry.name ?? null,
    sawOtherCategory,
  };
}

function isRetryableError(error) {
  if (!error) return false;
  if (error.name === 'UploadError' || error.name === 'MediaValidationError') {
    return Boolean(error.retryable);
  }
  const status = error.statusCode || error.status || error.response?.status;
  if (status === 429) return true;
  if (status >= 500) return true;
  if (status >= 400) return false;
  return true; // transport failure (timeout, socket reset, DNS)
}

/**
 * @typedef {object} UploadedAttachment
 * @property {string} attachmentID
 * @property {string} filename
 * @property {string} mimeType
 * @property {'image'|'video'|'audio'|'file'} attachmentType
 * @property {string} format
 * @property {number} size
 * @property {number} attempts
 */

/**
 * Creates an uploader bound to a session and HTTP client.
 *
 * @param {object} deps
 * @param {object} deps.session                     Kaisha session (dtsg, siteData…).
 * @param {object} deps.httpClient                  HTTP client (`request`/`post`).
 * @param {object} [deps.logger]
 * @param {object} [deps.uploadOptions]             Overrides for {@link DEFAULTS}.
 * @returns {{ upload: Function, uploadMany: Function, UPLOAD_URL: string }}
 */
function createMediaUploader({ session, httpClient, logger, uploadOptions = {} }) {
  const options = { ...DEFAULTS, ...uploadOptions };
  const noop = () => {};
  const log = logger || { debug: noop, info: noop, warn: noop, error: noop, child: () => log };

  function authFields() {
    const data = session?.data || {};
    return {
      fb_dtsg: data.dtsg || '',
      fb_dtsg_ag: data.fbDtsgAg || '',
      __user: data.userID || '',
      __a: '1',
      lsd: data.siteData || '',
    };
  }

  /**
   * Uploads one prepared media pointer. The pointer may be reused for retries.
   *
   * @param {import('./sources').MediaPointer & { validation: object }} media
   * @param {{ onProgress?: Function, signal?: AbortSignal }} [callOptions={}]
   * @returns {Promise<UploadedAttachment>}
   */
  async function upload(media, callOptions = {}) {
    if (!media || !media.validation) {
      throw new UploadError('upload() requires a prepared media object (run the media pipeline first)', { phase: 'prepare' });
    }
    const { validation } = media;
    // `media` is a PreparedMedia (pointer + validation) as produced by the
    // pipeline; accept the bare pointer too so the uploader is usable alone.
    const pointer = media.pointer || media;
    const onProgress = callOptions.onProgress || options.onProgress || null;
    const category = validation.category;
    const attachmentType = category === 'image' || category === 'video' || category === 'audio' ? category : 'file';

    let lastError = null;

    for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
      const boundary = generateBoundary();
      const { preamble, epilogue } = buildMultipartFrame(authFields(), boundary, media.filename, validation.mimeType);
      const total = preamble.length + (media.size ?? pointer.size) + epilogue.length;
      let sent = 0;

      const fileStream = pointer.openStream();
      const body = createMultipartStream({
        preambleBuffer: preamble,
        epilogueBuffer: epilogue,
        fileStream,
        onBytes: (bytes) => {
          sent += bytes;
          if (typeof onProgress === 'function') {
            try {
              onProgress({ uploaded: sent, total, percent: total ? Math.round((sent / total) * 100) : 0, attempt });
            } catch {
              // a throwing progress callback must not break the upload
            }
          }
        },
      });

      log.debug(`Uploading "${media.filename}" (${validation.mimeType}, ${formatBytes(media.size)}) attempt ${attempt}/${options.maxAttempts}`);

      try {
        const response = await httpClient.request({
          method: 'POST',
          url: UPLOAD_URL,
          data: body,
          timeout: options.timeoutMs,
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
          headers: {
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'content-length': String(total),
            'origin': 'https://www.facebook.com',
            'referer': 'https://www.facebook.com/',
            'x-requested-with': 'XMLHttpRequest',
            'accept': '*/*',
          },
        });

        const parsed = parseUploadResponse(response.data);
        const status = response.status || response.statusCode || 0;

        if (status >= 400) {
          const message = parsed?.error?.message ?? parsed?.errorDescription ?? `HTTP ${status}`;
          const error = new UploadError(
            `Facebook rejected the upload of "${media.filename}": ${message}`,
            { statusCode: status, phase: 'request' },
          );
          error.retryable = status === 429 || status >= 500;
          throw error;
        }

        if (!parsed) {
          const error = new UploadError(
            `Facebook returned a response that is not JSON for "${media.filename}"`,
            { phase: 'parse' },
          );
          error.retryable = true;
          throw error;
        }

        const extracted = extractAttachment(parsed, attachmentType);
        if (!extracted.attachmentID) {
          const detail = extracted.sawOtherCategory
            ? `Facebook returned a ${extracted.sawOtherCategory} ID for a ${attachmentType} upload`
            : 'Facebook did not return an attachment ID';
          const error = new UploadError(
            `Upload of "${media.filename}" was not confirmed: ${detail}`,
            { phase: 'confirm' },
          );
          error.retryable = false;
          throw error;
        }

        log.debug(`Uploaded "${media.filename}" → ${attachmentType} ID ${extracted.attachmentID}`);

        return {
          attachmentID: extracted.attachmentID,
          filename: media.filename,
          mimeType: validation.mimeType,
          attachmentType,
          format: validation.format,
          size: media.size,
          attempts: attempt,
        };
      } catch (err) {
        lastError = err instanceof UploadError
          ? err
          : new UploadError(
            `Uploading "${media.filename}" failed: ${err && err.message ? err.message : err}`,
            { statusCode: err && (err.statusCode || err.status), phase: 'request' },
            { cause: err instanceof Error ? err : undefined },
          );

        // Stop the file stream so the descriptor is released promptly.
        try {
          body.destroy();
          fileStream.destroy();
        } catch {
          // ignore: the stream may already be closed
        }

        const retryable = err && Object.prototype.hasOwnProperty.call(err, 'retryable')
          ? Boolean(err.retryable)
          : isRetryableError(err);

        if (!retryable || attempt === options.maxAttempts) break;

        const delay = options.retryDelayMs * 2 ** (attempt - 1);
        log.warn(`Upload attempt ${attempt} failed for "${media.filename}" (${lastError.message}); retrying in ${delay} ms`);
        await sleep(delay);
      }
    }

    throw lastError || new UploadError(`Uploading "${media.filename}" failed`, { phase: 'request' });
  }

  /**
   * Uploads several prepared media objects sequentially. Stops at the first
   * failure and reports which files were already accepted, so a partial batch
   * is never mistaken for a full one.
   *
   * @param {Array} mediaList
   * @param {{ onProgress?: Function }} [callOptions={}]
   * @returns {Promise<{ uploaded: UploadedAttachment[], failed: { filename: string, error: Error }|null }>}
   */
  async function uploadMany(mediaList, callOptions = {}) {
    const results = [];
    for (const media of mediaList) {
      try {
        results.push(await upload(media, callOptions));
      } catch (error) {
        return { uploaded: results, failed: { filename: media.filename, error } };
      }
    }
    return { uploaded: results, failed: null };
  }

  return { upload, uploadMany, UPLOAD_URL };
}

module.exports = {
  createMediaUploader,
  parseUploadResponse,
  extractAttachment,
  buildMultipartFrame,
  generateBoundary,
  isRetryableError,
  UPLOAD_URL,
};
