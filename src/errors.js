'use strict';

/**
 * @module errors
 * @description Typed error hierarchy for Kaisha FCA.
 *
 * Using specific error classes lets consumers catch individual failure
 * categories without fragile string-matching.
 *
 * All classes accept an optional `{ cause }` options object (ES2022 error
 * chaining) so the original underlying error is always available.
 *
 * Improvements:
 * - `toJSON()` method on every class for structured logging / serialisation.
 * - `RateLimitError` added for Facebook 429 / rate-limit responses.
 * - `ValidationError` added for API argument validation failures.
 */

/**
 * Base class for all Kaisha FCA errors.
 */
class KaishaError extends Error {
  /**
   * @param {string}  message
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = new.target.name;
    // Capture V8 stack trace when available
    if (Error.captureStackTrace) Error.captureStackTrace(this, new.target);
  }

  /**
   * Returns a plain-object representation suitable for JSON serialisation.
   *
   * @returns {{ name: string, message: string, cause?: string }}
   */
  toJSON() {
    const obj = { name: this.name, message: this.message };
    if (this.cause instanceof Error) obj.cause = this.cause.message;
    return obj;
  }
}

/** Thrown when authentication fails (bad credentials, expired session, etc.). */
class AuthenticationError extends KaishaError {}

/** Thrown when an HTTP request fails after all retry attempts. */
class NetworkError extends KaishaError {
  /**
   * @param {string}  message
   * @param {number}  [statusCode]
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, statusCode, options) {
    super(message, options);
    /** @type {number|undefined} */
    this.statusCode = statusCode;
  }

  toJSON() {
    return { ...super.toJSON(), statusCode: this.statusCode };
  }
}

/**
 * Thrown when Facebook returns HTTP 429 or an explicit rate-limit response.
 * Extends `NetworkError` so existing `instanceof NetworkError` checks still
 * catch it.
 */
class RateLimitError extends NetworkError {
  /**
   * @param {string}  message
   * @param {number}  [retryAfterMs] - Suggested wait before retrying (ms).
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, retryAfterMs, options) {
    super(message, 429, options);
    /** @type {number|undefined} */
    this.retryAfterMs = retryAfterMs;
  }

  toJSON() {
    return { ...super.toJSON(), retryAfterMs: this.retryAfterMs };
  }
}

/** Thrown when the MQTT connection cannot be established or maintained. */
class ConnectionError extends KaishaError {}

/** Thrown when a session file cannot be read, decrypted, or validated. */
class SessionError extends KaishaError {}

/** Thrown when a plugin violates its expected contract. */
class PluginError extends KaishaError {
  /**
   * @param {string}  message
   * @param {string}  [pluginName]
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, pluginName, options) {
    super(message, options);
    /** @type {string|undefined} */
    this.pluginName = pluginName;
  }

  toJSON() {
    return { ...super.toJSON(), pluginName: this.pluginName };
  }
}

/** Thrown when a configuration value is invalid. */
class ConfigurationError extends KaishaError {}

/** Thrown when an attachment upload or download fails. */
class AttachmentError extends KaishaError {}

/** Thrown when an API argument fails validation. */
class ValidationError extends KaishaError {
  /**
   * @param {string}  message
   * @param {string}  [field] - The argument or field name that failed.
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, field, options) {
    super(message, options);
    /** @type {string|undefined} */
    this.field = field;
  }

  toJSON() {
    return { ...super.toJSON(), field: this.field };
  }
}

/**
 * Base class for media-pipeline failures (detection, validation, conversion,
 * upload preparation).
 */
class MediaError extends KaishaError {
  /**
   * @param {string} message
   * @param {string} [code] - Stable machine-readable code, e.g. 'MEDIA_TOO_LARGE'.
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, code, options) {
    super(message, options);
    /** @type {string|undefined} */
    this.code = code;
  }

  toJSON() {
    return { ...super.toJSON(), code: this.code };
  }
}

/**
 * Thrown when a file's format is not something the pipeline (or Facebook) can
 * handle. The error carries the detected format and every supported format so
 * callers can suggest a conversion path instead of guessing.
 */
class UnsupportedFormatError extends MediaError {
  /**
   * @param {string}   message
   * @param {object}   [details={}]
   * @param {string}   [details.format]     Detected or declared format.
   * @param {string[]} [details.supported]  Formats that are accepted.
   * @param {string}   [details.category]
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, details = {}, options) {
    super(message, 'MEDIA_UNSUPPORTED_FORMAT', options);
    /** @type {string|undefined} */
    this.format = details.format;
    /** @type {string[]} */
    this.supported = details.supported || [];
    /** @type {string|undefined} */
    this.category = details.category;
  }

  toJSON() {
    return { ...super.toJSON(), format: this.format, category: this.category, supported: this.supported };
  }
}

/**
 * Thrown when a media file exists and is recognised but cannot be sent as-is:
 * empty, truncated, corrupted, too large, or labelled with the wrong type.
 */
class MediaValidationError extends MediaError {
  /**
   * @param {string} message
   * @param {object} [details={}]
   * @param {string} [details.field]     Offending field ('size', 'signature', 'mime', …).
   * @param {string} [details.declared]  Declared MIME type.
   * @param {string} [details.detected]  Detected MIME type.
   * @param {string} [details.reason]
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, details = {}, options) {
    super(message, details.reason || 'MEDIA_INVALID', options);
    /** @type {string|undefined} */
    this.field = details.field;
    /** @type {string|undefined} */
    this.declared = details.declared;
    /** @type {string|undefined} */
    this.detected = details.detected;
  }

  toJSON() {
    return { ...super.toJSON(), field: this.field, declared: this.declared, detected: this.detected };
  }
}

/**
 * Thrown when an upload fails, is rejected by Facebook, or completes without
 * returning an attachment ID. An upload is never reported as successful
 * without that ID.
 */
class UploadError extends MediaError {
  /**
   * @param {string} message
   * @param {object} [details={}]
   * @param {number} [details.statusCode]
   * @param {string} [details.phase]  'spool'|'request'|'parse'|'confirm'
   * @param {{ cause?: Error }} [options]
   */
  constructor(message, details = {}, options) {
    super(message, 'MEDIA_UPLOAD_FAILED', options);
    /** @type {number|undefined} */
    this.statusCode = details.statusCode;
    /** @type {string|undefined} */
    this.phase = details.phase;
  }

  toJSON() {
    return { ...super.toJSON(), statusCode: this.statusCode, phase: this.phase };
  }
}

module.exports = {
  KaishaError,
  AuthenticationError,
  NetworkError,
  RateLimitError,
  ConnectionError,
  SessionError,
  PluginError,
  ConfigurationError,
  AttachmentError,
  ValidationError,
  MediaError,
  UnsupportedFormatError,
  MediaValidationError,
  UploadError,
};
