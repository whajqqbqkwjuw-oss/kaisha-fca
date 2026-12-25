'use strict';

/**
 * @module media/validate
 * @description Validation stage of the Kaisha FCA media pipeline.
 *
 * Order of operations for every file:
 *   1. size         — empty files and files above the category limit are rejected;
 *   2. signature    — the real format is read from the bytes;
 *   3. declaration  — extension and MIME type must agree with the bytes;
 *   4. structure    — truncated/corrupted containers are rejected;
 *   5. category     — image/video/audio structure is inspected (dimensions etc.).
 *
 * A rejection is always a typed error (`UnsupportedFormatError`,
 * `MediaValidationError`) with a stable `code`, so callers never have to parse
 * message text.
 */

const { sniff, matchesDeclaredType } = require('./detect');
const mime = require('./mime');
const { inspectImage, imageProblems } = require('./image');
const { inspectVideo } = require('./video');
const { inspectAudio } = require('./audio');
const {
  UnsupportedFormatError,
  MediaValidationError,
} = require('../errors');

const MIB = 1024 * 1024;

/**
 * Conservative defaults. Messenger enforces its own ceiling per attachment and
 * can reject anything below these numbers; these limits exist so a caller finds
 * out before uploading a file that cannot be sent, not to promise acceptance.
 *
 * @type {{ maxBytes: Record<string, number>, maxAttachmentBytes: number, maxAttachmentsPerMessage: number, maxWidth: number, maxHeight: number, maxPixels: number }}
 */
const DEFAULT_LIMITS = Object.freeze({
  maxBytes: Object.freeze({
    image: 25 * MIB,
    video: 25 * MIB,
    audio: 25 * MIB,
    document: 25 * MIB,
    archive: 25 * MIB,
    text: 25 * MIB,
    unknown: 25 * MIB,
  }),
  maxAttachmentBytes: 25 * MIB,
  maxAttachmentsPerMessage: 25,
  maxWidth: 65_535,
  maxHeight: 65_535,
  maxPixels: 100_000_000,
});

function supportedSummary(category) {
  const map = mime.extensionsByCategory();
  return category && map[category] ? map[category] : Object.values(map).flat();
}

/**
 * @typedef {object} ValidationResult
 * @property {string} format
 * @property {string} mimeType
 * @property {string} category
 * @property {string} extension
 * @property {number} size
 * @property {import('./detect').DetectResult} detected
 * @property {object|null} image
 * @property {object|null} video
 * @property {object|null} audio
 * @property {string[]} warnings
 */

/**
 * Validates a media buffer.
 *
 * @param {Buffer} buffer
 * @param {object} [options={}]
 * @param {string} [options.filename]          Original filename (extension is checked).
 * @param {string} [options.mimeType]          Declared MIME type.
 * @param {string} [options.category]          Expected category (image/video/audio/…).
 * @param {boolean} [options.allowMimeMismatch=false]  Keep the detected type and warn instead of failing.
 * @param {boolean} [options.allowExtensionMismatch=false]
 * @param {boolean} [options.skipStructure=false]      Skip category inspectors (used for fast heads).
 * @param {object} [options.limits]            Overrides for {@link DEFAULT_LIMITS}.
 * @returns {ValidationResult}
 * @throws {UnsupportedFormatError|MediaValidationError}
 */
function validateMedia(buffer, options = {}) {
  const {
    filename = '',
    mimeType = '',
    category = null,
    allowMimeMismatch = false,
    allowExtensionMismatch = false,
    skipStructure = false,
    limits: limitOverrides = {},
  } = options;

  const limits = {
    ...DEFAULT_LIMITS,
    ...limitOverrides,
    maxBytes: { ...DEFAULT_LIMITS.maxBytes, ...(limitOverrides.maxBytes || {}) },
  };

  const warnings = [];

  if (!Buffer.isBuffer(buffer)) {
    throw new MediaValidationError('media validation requires a Buffer', { field: 'buffer', reason: 'MEDIA_NOT_A_BUFFER' });
  }
  if (buffer.length === 0) {
    throw new MediaValidationError('the file is empty (0 bytes)', { field: 'size', reason: 'MEDIA_EMPTY' });
  }

  const declaredMime = mimeType ? mime.normaliseMimeType(mimeType) : '';
  const declaredDefinition = declaredMime ? mime.formatForMimeType(declaredMime) : null;
  const declaredExtension = mime.extensionOf(filename);
  const extensionDefinition = declaredExtension ? mime.formatForFilename(filename) : null;

  const detected = sniff(buffer, { filename });

  if (!detected.detected) {
    // Unknown signature. If the caller declared a text-ish file, say so plainly;
    // otherwise the format is genuinely unsupported.
    throw new UnsupportedFormatError(
      `Unrecognised file format${filename ? ` for "${filename}"` : ''}: the file signature does not match any supported format`,
      { format: declaredExtension || null, category: category || null, supported: supportedSummary(category) },
    );
  }

  // An ambiguous container (ASF, OLE2, ISO brands) resolves against the declared type.
  let format = detected.format;
  if (!format && detected.candidates.length > 0) {
    const declaredFormat = declaredDefinition?.format || extensionDefinition?.format || null;
    format = declaredFormat && detected.candidates.includes(declaredFormat)
      ? declaredFormat
      : detected.candidates[0];
    if (detected.candidates.length > 1 && !declaredFormat) {
      warnings.push(
        `the container is ambiguous (${detected.candidates.join(' or ')}); treating it as ${format}`,
      );
    }
  }

  const definition = format ? mime.FORMATS[format] : null;
  if (!definition) {
    throw new UnsupportedFormatError(
      `The container was recognised but its exact format is not supported (candidates: ${detected.candidates.join(', ') || 'none'})`,
      { format, supported: supportedSummary(category) },
    );
  }

  // ── declaration checks ───────────────────────────────────────────────────
  const declaredTypeForComparison = declaredMime || definition.mime;
  const comparison = matchesDeclaredType(detected, declaredTypeForComparison);
  const mismatchDetected = !comparison.matches && detected.detected;

  if (mismatchDetected) {
    const message =
      `The file's real type does not match how it is labelled: ${comparison.reason}. ` +
      `Detected ${definition.mime}.`;
    if (!allowMimeMismatch) {
      throw new MediaValidationError(message, {
        field: 'mime',
        declared: declaredTypeForComparison,
        detected: definition.mime,
        reason: 'MEDIA_MIME_MISMATCH',
      });
    }
    warnings.push(`${message} The detected type will be used.`);
  }

  if (declaredExtension && !extensionDefinition) {
    // Unknown extension: the signature decides, but the caller should know the
    // name will not round-trip.
    warnings.push(
      `the ".${declaredExtension}" extension is not a known media extension; the detected type ${definition.mime} will be used`,
    );
  } else if (extensionDefinition && extensionDefinition.format !== definition.format) {
    const family = areCompatible(extensionDefinition.format, definition.format);
    if (!family) {
      const message =
        `The filename says .${declaredExtension} (${extensionDefinition.mime}) but the content is ${definition.mime}.`;
      if (!allowExtensionMismatch) {
        throw new MediaValidationError(message, {
          field: 'extension',
          declared: extensionDefinition.mime,
          detected: definition.mime,
          reason: 'MEDIA_EXTENSION_MISMATCH',
        });
      }
      warnings.push(`${message} The detected type will be used.`);
    }
  }

  // ── size ─────────────────────────────────────────────────────────────────
  const categoryLimit = limits.maxBytes[definition.category] ?? limits.maxAttachmentBytes;
  if (buffer.length > categoryLimit) {
    throw new MediaValidationError(
      `The ${definition.category} is ${formatBytes(buffer.length)}, above the ${formatBytes(categoryLimit)} limit for ${definition.category} uploads`,
      { field: 'size', reason: 'MEDIA_TOO_LARGE', declared: definition.mime, detected: definition.mime },
    );
  }

  // ── structure ────────────────────────────────────────────────────────────
  if (!detected.complete) {
    throw new MediaValidationError(
      `The file looks truncated or corrupted: ${detected.completenessIssue || 'incomplete container'}`,
      {
        field: 'signature',
        declared: declaredTypeForComparison,
        detected: definition.mime,
        reason: 'MEDIA_TRUNCATED',
      },
    );
  }

  if (category && definition.category !== category) {
    throw new MediaValidationError(
      `Expected a ${category} but the file is ${definition.category} (${definition.mime})`,
      { field: 'category', detected: definition.mime, reason: 'MEDIA_CATEGORY_MISMATCH' },
    );
  }

  // ── category inspection ──────────────────────────────────────────────────
  let image = null;
  let video = null;
  let audio = null;

  if (!skipStructure) {
    if (definition.category === 'image') {
      image = inspectImage(buffer, { format: definition.format });
      const problems = imageProblems(image, {
        maxWidth: limits.maxWidth,
        maxHeight: limits.maxHeight,
        maxPixels: limits.maxPixels,
      });
      if (problems.length > 0) {
        throw new MediaValidationError(`Invalid image: ${problems.join('; ')}`, {
          field: 'structure',
          detected: definition.mime,
          reason: 'MEDIA_CORRUPT',
        });
      }
    } else if (definition.category === 'video') {
      video = inspectVideo(buffer, { format: definition.format });
    } else if (definition.category === 'audio') {
      audio = inspectAudio(buffer, { format: definition.format });
    }
  }

  return {
    format: definition.format,
    mimeType: definition.mime,
    category: definition.category,
    extension: mime.EXTENSION_TO_FORMAT && findExtensionForFormat(definition.format, declaredExtension),
    size: buffer.length,
    detected,
    image,
    video,
    audio,
    warnings,
  };
}

/** Formats that legitimately share a signature family. */
function areCompatible(a, b) {
  if (a === b) return true;
  const families = [
    ['heic', 'heif'],
    ['wmv', 'wma'],
    ['doc', 'xls', 'ppt'],
    ['zip', 'docx', 'xlsx', 'pptx'],
    ['mp4', 'm4v', 'mov', 'm4a', '3gp'],
    ['ogg', 'opus'],
    ['mpeg', 'ts'],
  ];
  return families.some((family) => family.includes(a) && family.includes(b));
}

function findExtensionForFormat(format, preferred) {
  if (preferred && mime.EXTENSION_TO_FORMAT[preferred] === format) return preferred;
  const match = Object.entries(mime.EXTENSION_TO_FORMAT).find(([, value]) => value === format);
  return match ? match[0] : '';
}

/**
 * Formats a byte count for messages.
 *
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MIB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

module.exports = {
  DEFAULT_LIMITS,
  validateMedia,
  formatBytes,
  supportedSummary,
};
