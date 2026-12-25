'use strict';

/**
 * @module media
 * @description Central media pipeline for Kaisha FCA.
 *
 * One entry point for everything media-related:
 *
 *   detect()      — what are these bytes, really?
 *   validate()    — is this file safe and sane to send?
 *   prepare()     — resolve a path/Buffer/stream/URL and validate it
 *   upload()      — stream it to Facebook and confirm the attachment ID
 *   convert()     — explicit, opt-in conversion (never automatic)
 *   capabilities()— what is supported, what is unverified, what is not possible
 *
 * Nothing here contacts Facebook until `upload()` is called.
 */

const { createTempStore } = require('./cleanup');
const { resolveSource } = require('./sources');
const { validateMedia, DEFAULT_LIMITS, formatBytes } = require('./validate');
const { createMediaUploader } = require('./upload');
const { convertBuffer, conversionSupport, findConverter } = require('./conversion');
const mime = require('./mime');
const { sniff, matchesDeclaredType } = require('./detect');
const { inspectImage } = require('./image');
const { inspectVideo } = require('./video');
const { inspectAudio } = require('./audio');
const { UnsupportedFormatError, MediaValidationError } = require('../errors');

/**
 * Formats Messenger is known to render inline in a conversation, versus formats
 * Kaisha can send and validate but whose in-thread rendering is decided by
 * Facebook and has not been verified here. This table is documentation, not a
 * promise: the upload confirmation (attachment ID) is the only success signal.
 */
const RENDERING_SUPPORT = Object.freeze({
  image: {
    inline: ['jpeg', 'png', 'gif', 'webp'],
    unverified: ['bmp', 'tiff', 'heic', 'heif', 'avif', 'ico'],
  },
  video: {
    inline: ['mp4', 'mov', 'm4v'],
    unverified: ['webm', 'mkv', 'avi', 'wmv', '3gp', 'mpeg', 'ts'],
  },
  audio: {
    inline: ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'opus'],
    unverified: ['flac', 'wma', 'amr', 'aiff'],
  },
  document: {
    inline: [],
    unverified: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip', 'rar', '7z', 'csv', 'json', 'txt'],
  },
});

/**
 * Builds the capabilities report for docs, tests and runtime introspection.
 *
 * @param {object} [deps={}]
 * @returns {object}
 */
function capabilities(deps = {}) {
  const byCategory = mime.extensionsByCategory();
  return {
    project: 'Kaisha FCA',
    formats: mime.listFormats(),
    extensionsByCategory: byCategory,
    limits: deps.limits || DEFAULT_LIMITS,
    detection: {
      method: 'file signatures and container structure',
      trustsExtension: false,
      ambiguousContainers: ['wmv/wma (ASF)', 'doc/xls/ppt (OLE2)', 'heic/heif (ISO-BMFF)', 'm4v/mp4/3gp (ISO-BMFF)'],
    },
    checks: [
      'empty file',
      'byte size per category',
      'signature vs declared MIME type',
      'signature vs filename extension',
      'container completeness (IEND, EOI, central directory, moov, %%EOF…)',
      'image dimensions and pixel count',
      'video/audio structure read from the container',
    ],
    upload: {
      endpoint: 'https://upload.facebook.com/ajax/mercury/upload.php',
      streaming: true,
      confirmedByAttachmentID: true,
      retries: 'network / 5xx / 429 only, bounded',
      maxAttachmentsPerMessage: DEFAULT_LIMITS.maxAttachmentsPerMessage,
    },
    conversion: conversionSupport(),
    rendering: {
      note:
        'Facebook decides how an attachment renders. "inline" lists formats Messenger is known to display ' +
        'in a conversation; "unverified" lists formats Kaisha can validate and upload but whose in-thread ' +
        'rendering has not been verified against a live account. An upload is only ever reported successful ' +
        'when Facebook returns an attachment ID.',
      ...RENDERING_SUPPORT,
    },
  };
}

/**
 * @typedef {object} PreparedMedia
 * @property {import('./sources').MediaPointer} pointer
 * @property {import('./validate').ValidationResult} validation
 * @property {string} filename
 * @property {number} size
 * @property {() => Promise<void>} cleanup
 */

/**
 * Creates the media pipeline.
 *
 * @param {object} [deps={}]
 * @param {object} [deps.session]      Kaisha session (required for upload()).
 * @param {object} [deps.httpClient]   Kaisha HTTP client (required for upload()).
 * @param {object} [deps.logger]
 * @param {object} [deps.limits]       Overrides for {@link DEFAULT_LIMITS}.
 * @param {object} [deps.uploadOptions] Retry/timeout overrides for the uploader.
 * @param {import('./cleanup').TempStore} [deps.tempStore]
 * @param {boolean} [deps.installSignalHandlers=false]
 * @returns {object} pipeline
 */
function createMediaPipeline({
  session,
  httpClient,
  logger,
  limits = {},
  uploadOptions = {},
  tempStore,
  installSignalHandlers = false,
} = {}) {
  const effectiveLimits = {
    ...DEFAULT_LIMITS,
    ...limits,
    maxBytes: { ...DEFAULT_LIMITS.maxBytes, ...(limits.maxBytes || {}) },
  };
  const store = tempStore || createTempStore({ installSignalHandlers });
  const uploader = session && httpClient
    ? createMediaUploader({ session, httpClient, logger, uploadOptions })
    : null;

  /**
   * Validates media.
   *
   * A `Buffer` is validated synchronously with no I/O. Any other source (path,
   * URL, stream, object) is resolved, read and validated asynchronously, so
   * `await` the result whenever you are not passing a Buffer.
   *
   * @param {string|Buffer|import('stream').Readable|object} source
   * @param {object} [options]
   * @param {string} [options.filename]
   * @param {string} [options.mimeType]
   * @param {string} [options.category]
   * @param {boolean} [options.allowMimeMismatch]
   * @returns {import('./validate').ValidationResult|Promise<import('./validate').ValidationResult>}
   */
  function validate(source, options = {}) {
    if (Buffer.isBuffer(source)) {
      return validateMedia(source, { limits: effectiveLimits, ...options });
    }
    return withSourceBuffer(source, options, (buffer, pointer) => validateMedia(buffer, {
      limits: effectiveLimits,
      filename: options.filename ?? pointer.filename,
      mimeType: options.mimeType ?? pointer.mimeType ?? '',
      category: options.category,
      allowMimeMismatch: options.allowMimeMismatch,
    }));
  }

  /**
   * Detects a source's format.
   *
   * A `Buffer` is sniffed synchronously; any other source is resolved and read
   * asynchronously.
   *
   * @param {string|Buffer|import('stream').Readable|object} source
   * @param {object} [options]
   * @returns {object|Promise<object>}
   */
  function detect(source, options = {}) {
    if (Buffer.isBuffer(source)) return sniff(source, options);
    return withSourceBuffer(source, options, (buffer, pointer) => sniff(buffer, {
      filename: options.filename ?? pointer.filename,
    }));
  }

  /**
   * Resolves a source, reads it into memory, runs `fn`, and always releases the
   * temporary file.
   *
   * @param {string|object} source
   * @param {object} options
   * @param {(buffer: Buffer, pointer: object) => any} fn
   * @returns {Promise<any>}
   */
  async function withSourceBuffer(source, options, fn) {
    const maxBytes = Math.max(
      ...Object.values(effectiveLimits.maxBytes),
      effectiveLimits.maxAttachmentBytes || 0,
    );
    const pointer = await resolveSource(source, {
      store,
      limits: { ...effectiveLimits, maxBytes },
    });
    try {
      if (options.filename) pointer.filename = options.filename;
      const buffer = await pointer.readAll();
      return fn(buffer, pointer);
    } finally {
      await pointer.cleanup();
    }
  }

  /**
   * Resolves (path/URL/Buffer/stream), validates and, when explicitly asked,
   * converts a source into a prepared media object.
   *
   * @param {string|Buffer|import('stream').Readable|object} source
   * @param {object} [options={}]
   * @param {string} [options.filename]
   * @param {string} [options.mimeType]
   * @param {string} [options.category]
   * @param {string} [options.convert]              Target format id (opt-in conversion).
   * @param {boolean} [options.allowMimeMismatch]
   * @returns {Promise<PreparedMedia>}
   */
  async function prepare(source, options = {}) {
    const maxBytes = Math.max(
      ...Object.values(effectiveLimits.maxBytes),
      effectiveLimits.maxAttachmentBytes || 0,
    );

    const pointer = await resolveSource(source, {
      store,
      limits: { ...effectiveLimits, maxBytes },
    });

    try {
      if (options.filename) pointer.filename = options.filename;

      let buffer = await pointer.readAll();
      let validation = validate(buffer, {
        filename: pointer.filename,
        mimeType: options.mimeType ?? pointer.mimeType ?? '',
        category: options.category,
        allowMimeMismatch: options.allowMimeMismatch,
      });

      if (options.convert && options.convert !== validation.format) {
        const converted = await convertBuffer(buffer, {
          to: options.convert,
          from: validation.format,
          store,
          ffmpegPath: options.ffmpegPath,
          timeoutMs: options.timeoutMs,
          maxBytes: effectiveLimits.maxBytes[options.category || validation.category],
        });
        // Replace the pointer with the converted bytes.
        await pointer.cleanup();
        const name = pointer.filename.replace(/\.[A-Za-z0-9]{1,8}$/, '') || 'media';
        const extension = mime.EXTENSION_TO_FORMAT && Object.entries(mime.EXTENSION_TO_FORMAT)
          .find(([, format]) => format === converted.to)?.[0] || converted.to;
        pointer.buffer = converted.buffer;
        pointer.path = null;
        pointer.filename = `${name}.${extension}`;
        pointer.mimeType = converted.mimeType;
        pointer.size = converted.buffer.length;
        buffer = converted.buffer;
        validation = validate(buffer, {
          filename: pointer.filename,
          mimeType: converted.mimeType,
          category: options.category || validation.category,
        });
        validation.convertedFrom = converted.from;
      }

      const prepared = {
        pointer,
        validation,
        filename: pointer.filename,
        size: pointer.size,
        async cleanup() {
          await pointer.cleanup();
        },
      };
      return prepared;
    } catch (err) {
      await pointer.cleanup();
      throw err;
    }
  }

  /**
   * Prepares several sources. If any file fails, every already-prepared file is
   * cleaned up and the error is re-thrown (no half-prepared batch is returned).
   *
   * @param {Array} sources
   * @param {object} [options]
   * @returns {Promise<PreparedMedia[]>}
   */
  async function prepareMany(sources, options = {}) {
    if (!Array.isArray(sources) || sources.length === 0) {
      throw new MediaValidationError('prepareMany requires a non-empty array of media sources', {
        field: 'sources',
        reason: 'MEDIA_NO_SOURCES',
      });
    }
    if (sources.length > effectiveLimits.maxAttachmentsPerMessage) {
      throw new MediaValidationError(
        `Facebook accepts at most ${effectiveLimits.maxAttachmentsPerMessage} attachments per message; received ${sources.length}`,
        { field: 'sources', reason: 'MEDIA_TOO_MANY_ATTACHMENTS' },
      );
    }

    const prepared = [];
    try {
      for (const source of sources) {
        prepared.push(await prepare(source, options));
      }
      return prepared;
    } catch (err) {
      await Promise.all(prepared.map((item) => item.cleanup().catch(() => {})));
      throw err;
    }
  }

  function requireUploader() {
    if (!uploader) {
      throw new MediaValidationError(
        'upload() needs the client session and HTTP client; create the pipeline with { session, httpClient } or call it through a logged-in client',
        { field: 'session', reason: 'MEDIA_NO_SESSION' },
      );
    }
    return uploader;
  }

  /**
   * Uploads one prepared media object and always releases its temporary files.
   *
   * @param {PreparedMedia} prepared
   * @param {{ onProgress?: Function, keepTemporary?: boolean }} [options]
   * @returns {Promise<object>} uploaded attachment
   */
  async function upload(prepared, options = {}) {
    if (!prepared || !prepared.pointer) {
      throw new MediaValidationError('upload() expects the result of prepare()', { field: 'prepared', reason: 'MEDIA_NOT_PREPARED' });
    }
    try {
      return await requireUploader().upload(prepared, options);
    } finally {
      if (!options.keepTemporary) await prepared.cleanup();
    }
  }

  /**
   * Uploads several prepared media objects sequentially.
   *
   * @param {PreparedMedia[]} preparedList
   * @param {{ onProgress?: Function, keepTemporary?: boolean }} [options]
   * @returns {Promise<{ uploaded: object[], failed: { filename: string, error: Error }|null }>}
   */
  async function uploadMany(preparedList, options = {}) {
    if (!Array.isArray(preparedList) || preparedList.length === 0) {
      throw new MediaValidationError('uploadMany requires a non-empty array of prepared media', {
        field: 'prepared',
        reason: 'MEDIA_NO_SOURCES',
      });
    }
    try {
      return await requireUploader().uploadMany(preparedList, options);
    } finally {
      if (!options.keepTemporary) {
        await Promise.all(preparedList.map((item) => item.cleanup().catch(() => {})));
      }
    }
  }

  /**
   * Explicit conversion of arbitrary bytes.
   *
   * @param {Buffer} buffer
   * @param {{ to: string, from?: string, timeoutMs?: number, ffmpegPath?: string }} options
   * @returns {Promise<object>}
   */
  async function convert(buffer, options) {
    return convertBuffer(buffer, {
      ...options,
      store,
      maxBytes: options.maxBytes || effectiveLimits.maxAttachmentBytes,
    });
  }

  return {
    detect,
    sniff,
    matchesDeclaredType,
    validate,
    prepare,
    prepareMany,
    upload,
    uploadMany,
    convert,
    capabilities,
    formats: mime.listFormats,
    extensionsByCategory: mime.extensionsByCategory,
    limits: effectiveLimits,
    tempStore: store,
    cleanup: () => store.cleanupAll(),
    hasConverter: () => Boolean(findConverter()),
    supportedFormatIds: () => Object.keys(mime.FORMATS),
    unsupported: (formatId) => {
      throw new UnsupportedFormatError(`The format "${formatId}" is not supported`, {
        format: formatId,
        supported: Object.keys(mime.FORMATS),
      });
    },
    formatBytes,
  };
}

module.exports = {
  createMediaPipeline,
  capabilities,
  RENDERING_SUPPORT,
  // re-exported building blocks
  detect: sniff,
  validateMedia,
  DEFAULT_LIMITS,
  listFormats: mime.listFormats,
  extensionsByCategory: mime.extensionsByCategory,
  inspectImage,
  inspectVideo,
  inspectAudio,
  convertBuffer,
  conversionSupport,
  createTempStore,
};
