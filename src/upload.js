'use strict';

/**
 * @module upload
 * @description Handles multipart file uploads to Facebook's Messenger upload
 * endpoint, returning the attachment IDs required by the send API.
 *
 * Supports uploading from a local file path, a raw Buffer, or a readable
 * stream.  MIME type detection falls back to 'application/octet-stream' when
 * the type cannot be inferred from the file extension.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const { AttachmentError } = require('./errors');

const UPLOAD_URL = 'https://upload.facebook.com/ajax/mercury/upload.php';

/**
 * Response fields Facebook uses to identify an uploaded attachment, in the
 * order they are checked, mapped to the attachment category they imply.
 *
 * Captured responses carry one of these per upload. GIFs come back as
 * `gif_id` — the identifier is real, but it is *not* a generic `uploadID`, and
 * treating it as one (or ignoring it) is what produced `uploadID: null`.
 *
 * @type {Readonly<Record<string, 'image'|'video'|'audio'|'file'>>}
 */
const UPLOAD_ID_FIELDS = Object.freeze({
  image_id: 'image',
  gif_id: 'image',
  video_id: 'video',
  audio_id: 'audio',
  file_id: 'file',
  attachment_id: 'file',
});

/**
 * Map of file extensions to MIME types for the attachment types that
 * Facebook Messenger accepts.
 *
 * @type {Record<string, string>}
 */
const EXTENSION_MIME_MAP = Object.freeze({
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  pdf: 'application/pdf',
  zip: 'application/zip',
  txt: 'text/plain',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
});

/**
 * Derives the Messenger attachment category from a MIME type.
 *
 * @param {string} mimeType
 * @returns {'image'|'video'|'audio'|'file'}
 */
function resolveAttachmentType(mimeType) {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'file';
}

/**
 * Resolves the MIME type for a given filename.
 *
 * @param {string} filename
 * @returns {string}
 */
function resolveMimeType(filename) {
  const ext = path.extname(filename).toLowerCase().replace('.', '');
  return EXTENSION_MIME_MAP[ext] ?? 'application/octet-stream';
}

/**
 * @typedef {object} AttachmentSource
 * @property {string|Buffer|import('stream').Readable} data
 *   - A local file path string, a raw Buffer, or a Readable stream.
 * @property {string} filename
 *   - The filename sent to Facebook (used to determine MIME type).
 * @property {string} [mimeType]
 *   - Override the inferred MIME type.
 */

/**
 * @typedef {object} UploadedAttachment
 * @property {string} attachmentID   - The Facebook attachment ID.
 * @property {string} filename       - The filename provided in the source.
 * @property {string} mimeType       - The resolved MIME type.
 * @property {'image'|'video'|'audio'|'file'} attachmentType - Category derived from mimeType.
 */

/**
 * Reads an AttachmentSource into a Buffer.
 *
 * @param {AttachmentSource} source
 * @returns {Promise<Buffer>}
 */
async function readSource(source) {
  const { data } = source;

  if (Buffer.isBuffer(data)) {
    return data;
  }

  if (typeof data === 'string') {
    const resolved = path.resolve(data);
    if (!fs.existsSync(resolved)) {
      throw new Error(`File not found: ${resolved}`);
    }
    return fs.promises.readFile(resolved);
  }

  if (data instanceof Readable) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      data.on('data', (chunk) => chunks.push(chunk));
      data.on('end', () => resolve(Buffer.concat(chunks)));
      data.on('error', reject);
    });
  }

  throw new TypeError(
    'AttachmentSource.data must be a file path string, a Buffer, or a Readable stream'
  );
}

/**
 * Builds a multipart/form-data body from a set of fields and a single file
 * part, without depending on the `form-data` package so we avoid adding a
 * dependency for something achievable with Node.js built-ins.
 *
 * @param {Record<string,string>} fields  - Text fields to include.
 * @param {string}   fileField            - Form field name for the file.
 * @param {string}   filename             - Filename to send.
 * @param {string}   mimeType             - MIME type of the file.
 * @param {Buffer}   fileBuffer           - Raw file content.
 * @param {string}   boundary             - Unique boundary string.
 * @returns {Buffer}
 */
function buildMultipartBody(fields, fileField, filename, mimeType, fileBuffer, boundary) {
  const CRLF = '\r\n';
  const parts = [];

  for (const [name, value] of Object.entries(fields)) {
    parts.push(
      `--${boundary}${CRLF}` +
      `Content-Disposition: form-data; name="${name}"${CRLF}` +
      `${CRLF}` +
      `${value}${CRLF}`
    );
  }

  const fileHeader =
    `--${boundary}${CRLF}` +
    `Content-Disposition: form-data; name="${fileField}"; filename="${filename}"${CRLF}` +
    `Content-Type: ${mimeType}${CRLF}` +
    `${CRLF}`;

  const closing = `${CRLF}--${boundary}--${CRLF}`;

  return Buffer.concat([
    Buffer.from(parts.join(''), 'utf8'),
    Buffer.from(fileHeader, 'utf8'),
    fileBuffer,
    Buffer.from(closing, 'utf8'),
  ]);
}

/**
 * Generates a random multipart boundary string.
 *
 * @returns {string}
 */
function generateBoundary() {
  return `----KaishaFormBoundary${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

/**
 * Parses an upload response body.
 *
 * @param {string|object} raw
 * @returns {{metadata: object, payload: object}}
 * @throws {AttachmentError} when the body is not JSON.
 */
function parseUploadBody(raw) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '');
  const cleaned = text.replace(/^for\s*\(\s*;;\s*\)\s*;/, '');
  try {
    const parsed = JSON.parse(cleaned);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('not an object');
    }
    return { parsed, text: cleaned };
  } catch {
    throw new AttachmentError(
      `Upload response is not valid JSON: ${cleaned.slice(0, 200)}`,
      { stage: 'parse', body: cleaned.slice(0, 300) },
    );
  }
}

/**
 * Locates the metadata object in an upload response.
 *
 * Facebook has returned `{payload:{metadata:[{…}]}}`,
 * `{payload:{metadata:{"0":{…}}}}`, `{payload:{metadata:{…}}}` and
 * `{payload:{attachments:[{…}]}}` across surfaces, so all of them are read.
 *
 * @param {object} parsed
 * @returns {object|null}
 */
function findUploadMetadata(parsed) {
  const payload = parsed && parsed.payload ? parsed.payload : null;
  if (!payload || typeof payload !== 'object') return null;

  const metadata = payload.metadata ?? payload.attachments ?? payload.files;
  if (!metadata || typeof metadata !== 'object') return null;

  // Arrays and index-keyed objects both keep the single upload under "0".
  const isIndexed = Array.isArray(metadata) || Object.prototype.hasOwnProperty.call(metadata, '0');
  const entry = isIndexed ? metadata[0] : metadata;
  return entry && typeof entry === 'object' ? entry : null;
}

/**
 * Extracts the attachment identifier from upload metadata.
 *
 * @param {object} metadata
 * @returns {{attachmentID: string, idField: string, idKind: 'image'|'video'|'audio'|'file'}|null}
 */
function extractAttachmentID(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  for (const [field, kind] of Object.entries(UPLOAD_ID_FIELDS)) {
    const value = metadata[field];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    return { attachmentID: String(value), idField: field, idKind: kind };
  }
  return null;
}

/**
 * Validates that the identifier Facebook returned matches the uploaded file's
 * category. A video ID for an image upload means the response does not belong to
 * this request, so it must not be reported as success.
 *
 * @param {'image'|'video'|'audio'|'file'} expected
 * @param {'image'|'video'|'audio'|'file'} actual
 * @returns {boolean}
 */
function idKindMatches(expected, actual) {
  if (expected === actual) return true;
  // Facebook answers document uploads with file_id, and images sent as files
  // (e.g. SVG) can legitimately come back as file_id.
  if (expected === 'file' || actual === 'file') return true;
  return false;
}

/**
 * Bounded, in-process memo of successful uploads, keyed by content hash, so a
 * caller-level retry (or two concurrent sends of the same file) cannot upload
 * the same bytes twice.
 *
 * @param {object} [options={}]
 * @param {number} [options.ttlMs=300000]  How long a confirmed ID is reused.
 * @param {number} [options.maxEntries=200]
 * @returns {{run: Function, size: Function, clear: Function}}
 */
function createUploadCache({ ttlMs = 5 * 60 * 1000, maxEntries = 200 } = {}) {
  /** @type {Map<string, {value: object, expiresAt: number}>} */
  const completed = new Map();
  /** @type {Map<string, Promise<object>>} */
  const inflight = new Map();

  function prune() {
    const now = Date.now();
    for (const [key, entry] of completed) {
      if (entry.expiresAt <= now) completed.delete(key);
    }
    while (completed.size > maxEntries) {
      const oldest = completed.keys().next().value;
      completed.delete(oldest);
    }
  }

  /**
   * Runs `fn` once per key and reuses the result while it is fresh.
   *
   * @param {string} key
   * @param {() => Promise<object>} fn
   * @returns {Promise<object>}
   */
  async function run(key, fn) {
    prune();
    const hit = completed.get(key);
    if (hit) return { ...hit.value, deduplicated: true };

    const pending = inflight.get(key);
    if (pending) {
      const value = await pending;
      return { ...value, deduplicated: true };
    }

    const promise = (async () => fn())();
    inflight.set(key, promise);
    try {
      const value = await promise;
      completed.set(key, { value, expiresAt: Date.now() + ttlMs });
      return value;
    } finally {
      inflight.delete(key);
    }
  }

  return {
    run,
    size: () => completed.size,
    clear: () => { completed.clear(); inflight.clear(); },
  };
}

/** Process-wide upload cache shared by every client instance. */
const defaultUploadCache = createUploadCache();

/**
 * Uploads a single attachment to Facebook's Messenger upload endpoint.
 *
 * @param {AttachmentSource}              source
 * @param {import('./session').Session}   session
 * @param {import('./http').HttpClient}   httpClient
 * @param {import('./logger').Logger}     logger
 * @returns {Promise<UploadedAttachment>}
 * @throws {Error} If the upload fails or Facebook returns no attachment ID.
 */
async function uploadAttachment(source, session, httpClient, logger, options = {}) {
  if (!source || typeof source !== 'object' || source.data === undefined) {
    throw new AttachmentError('uploadAttachment: source must be { data, filename }', { stage: 'validate' });
  }
  if (typeof source.filename !== 'string' || source.filename.trim() === '') {
    throw new AttachmentError('uploadAttachment: source.filename must be a non-empty string', { stage: 'validate' });
  }
  if (!session || !session.data || !session.data.dtsg) {
    throw new AttachmentError('uploadAttachment: the session has no fb_dtsg token; log in again', { stage: 'validate' });
  }

  const mimeType = source.mimeType ?? resolveMimeType(source.filename);
  const expectedKind = resolveAttachmentType(mimeType);
  const cache = options.cache === null ? null : (options.cache || defaultUploadCache);

  logger.debug(`Uploading attachment "${source.filename}" (${mimeType})`);
  const fileBuffer = await readSource(source);

  if (fileBuffer.length === 0) {
    throw new AttachmentError(`Attachment "${source.filename}" is empty`, { stage: 'validate' });
  }

  const cacheKey = crypto.createHash('sha256')
    .update(fileBuffer)
    .update('\0')
    .update(source.filename)
    .digest('hex');

  const performUpload = async () => {
    const boundary = generateBoundary();

    const fields = {
      fb_dtsg: session.data.dtsg,
      fb_dtsg_ag: session.data.fbDtsgAg ?? '',
      __user: session.data.userID,
      __a: '1',
      lsd: session.data.siteData ?? '',
    };

    const body = buildMultipartBody(
      fields,
      'upload_1024',
      source.filename,
      mimeType,
      fileBuffer,
      boundary,
    );

    const res = await httpClient.request({
      method: 'POST',
      url: UPLOAD_URL,
      data: body,
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'origin': 'https://www.facebook.com',
        'referer': 'https://www.facebook.com/',
        'x-requested-with': 'XMLHttpRequest',
      },
    });

    const { parsed, text } = parseUploadBody(res.data);

    if (res.status >= 400) {
      const message = (parsed && parsed.error && (parsed.error.message || parsed.error))
        || parsed?.errorDescription
        || `HTTP ${res.status}`;
      throw new AttachmentError(
        `Attachment upload failed: ${typeof message === 'string' ? message : JSON.stringify(message).slice(0, 200)}`,
        { stage: 'request', statusCode: res.status, body: text.slice(0, 300) },
      );
    }

    if (parsed && parsed.error) {
      const detail = typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error).slice(0, 200);
      throw new AttachmentError(`Attachment upload was rejected: ${detail}`, {
        stage: 'request',
        statusCode: res.status,
        body: text.slice(0, 300),
      });
    }

    const metadata = findUploadMetadata(parsed);
    const identified = extractAttachmentID(metadata);

    if (!identified) {
      // Distinguish "Facebook answered nothing usable" from "answered with the
      // wrong kind of identifier" so the diagnosis is actionable.
      const keys = metadata ? Object.keys(metadata).slice(0, 12).join(', ') : '(no metadata)';
      throw new AttachmentError(
        `Upload of "${source.filename}" was not confirmed: Facebook returned no attachment ID `
        + `(expected one of ${Object.keys(UPLOAD_ID_FIELDS).join(', ')}; metadata keys: ${keys})`,
        { stage: 'confirm', statusCode: res.status, body: text.slice(0, 300) },
      );
    }

    if (!idKindMatches(expectedKind, identified.idKind)) {
      throw new AttachmentError(
        `Upload of "${source.filename}" was not confirmed: Facebook returned a ${identified.idKind} ID `
        + `(${identified.idField}) for a ${expectedKind} upload`,
        { stage: 'confirm', statusCode: res.status, body: text.slice(0, 300) },
      );
    }

    logger.debug(`Attachment uploaded. ${identified.idField}=${identified.attachmentID}`);

    return {
      attachmentID: identified.attachmentID,
      idField: identified.idField,
      idKind: identified.idKind,
      filename: source.filename,
      mimeType: metadata.mimeType ?? metadata.filetype ?? mimeType,
      filetype: metadata.filetype ?? null,
      attachmentType: expectedKind,
    };
  };

  const result = cache ? await cache.run(cacheKey, performUpload) : await performUpload();
  if (result.deduplicated) {
    logger.debug(`Reused confirmed upload for "${source.filename}" (${result.attachmentID})`);
  }
  return result;
}

/**
 * Uploads multiple attachments in sequence and returns an array of results.
 * Sequential uploading avoids race conditions on Facebook's upload service.
 *
 * @param {AttachmentSource[]}            sources
 * @param {import('./session').Session}   session
 * @param {import('./http').HttpClient}   httpClient
 * @param {import('./logger').Logger}     logger
 * @returns {Promise<UploadedAttachment[]>}
 */
async function uploadAttachments(sources, session, httpClient, logger) {
  if (!Array.isArray(sources) || sources.length === 0) {
    throw new TypeError('sources must be a non-empty array of AttachmentSource objects');
  }

  const results = [];
  for (const source of sources) {
    const result = await uploadAttachment(source, session, httpClient, logger);
    results.push(result);
  }
  return results;
}

module.exports = {
  uploadAttachment,
  uploadAttachments,
  resolveMimeType,
  resolveAttachmentType,
  // Exported for testing and for callers that want the same parsing rules.
  parseUploadBody,
  findUploadMetadata,
  extractAttachmentID,
  idKindMatches,
  createUploadCache,
  UPLOAD_ID_FIELDS,
  UPLOAD_URL,
};
