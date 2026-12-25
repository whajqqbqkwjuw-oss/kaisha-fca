'use strict';

/**
 * @module media/mime
 * @description Format registry for the Kaisha FCA media pipeline.
 *
 * Every format Kaisha FCA knows how to *inspect* is listed here, together with
 * its canonical MIME type, category and the signature family used to confirm
 * it in {@link module:media/detect}. Being listed means "we can identify and
 * validate it"; it does **not** mean Messenger accepts it. Facebook's own
 * accept/reject response is the only authority on that, and an upload is never
 * reported as successful without an attachment ID (see `media/upload`).
 */

/**
 * @typedef {'image'|'video'|'audio'|'document'|'archive'|'text'} MediaCategory
 */

/**
 * @typedef {object} FormatDefinition
 * @property {string}        format    Canonical short id, e.g. 'jpeg'.
 * @property {string}        mime      Canonical MIME type.
 * @property {MediaCategory} category  Coarse category.
 * @property {string}        label     Human label.
 * @property {string[]}      aliases   Alternative MIME types that mean the same.
 */

/** @type {Record<string, FormatDefinition>} */
const FORMATS = Object.freeze({
  // ── images ───────────────────────────────────────────────────────────────
  jpeg: { format: 'jpeg', mime: 'image/jpeg', category: 'image', label: 'JPEG image', aliases: ['image/jpg', 'image/pjpeg'] },
  png: { format: 'png', mime: 'image/png', category: 'image', label: 'PNG image', aliases: ['image/x-png', 'image/apng'] },
  gif: { format: 'gif', mime: 'image/gif', category: 'image', label: 'GIF image', aliases: [] },
  webp: { format: 'webp', mime: 'image/webp', category: 'image', label: 'WebP image', aliases: [] },
  bmp: { format: 'bmp', mime: 'image/bmp', category: 'image', label: 'BMP image', aliases: ['image/x-bmp', 'image/x-ms-bmp'] },
  tiff: { format: 'tiff', mime: 'image/tiff', category: 'image', label: 'TIFF image', aliases: ['image/x-tiff'] },
  heic: { format: 'heic', mime: 'image/heic', category: 'image', label: 'HEIC image', aliases: ['image/heic-sequence', 'image/x-heic'] },
  heif: { format: 'heif', mime: 'image/heif', category: 'image', label: 'HEIF image', aliases: ['image/heif-sequence', 'image/hif'] },
  avif: { format: 'avif', mime: 'image/avif', category: 'image', label: 'AVIF image', aliases: [] },
  ico: { format: 'ico', mime: 'image/x-icon', category: 'image', label: 'ICO icon', aliases: ['image/vnd.microsoft.icon', 'image/ico'] },

  // ── video ────────────────────────────────────────────────────────────────
  mp4: { format: 'mp4', mime: 'video/mp4', category: 'video', label: 'MP4 video', aliases: ['application/mp4'] },
  mov: { format: 'mov', mime: 'video/quicktime', category: 'video', label: 'QuickTime video', aliases: [] },
  m4v: { format: 'm4v', mime: 'video/x-m4v', category: 'video', label: 'M4V video', aliases: ['video/m4v'] },
  webm: { format: 'webm', mime: 'video/webm', category: 'video', label: 'WebM video', aliases: [] },
  mkv: { format: 'mkv', mime: 'video/x-matroska', category: 'video', label: 'Matroska video', aliases: ['video/x-matroska'] },
  avi: { format: 'avi', mime: 'video/x-msvideo', category: 'video', label: 'AVI video', aliases: ['video/avi', 'video/msvideo'] },
  wmv: { format: 'wmv', mime: 'video/x-ms-wmv', category: 'video', label: 'WMV video', aliases: ['video/wmv'] },
  '3gp': { format: '3gp', mime: 'video/3gpp', category: 'video', label: '3GPP video', aliases: ['video/3gp'] },
  mpeg: { format: 'mpeg', mime: 'video/mpeg', category: 'video', label: 'MPEG video', aliases: ['video/mpg', 'video/x-mpeg'] },
  ts: { format: 'ts', mime: 'video/mp2t', category: 'video', label: 'MPEG transport stream', aliases: ['video/mts', 'video/vnd.dlna.mpeg-tts'] },

  // ── audio ────────────────────────────────────────────────────────────────
  mp3: { format: 'mp3', mime: 'audio/mpeg', category: 'audio', label: 'MP3 audio', aliases: ['audio/mp3', 'audio/x-mp3', 'audio/mpeg3', 'audio/x-mpeg-3'] },
  wav: { format: 'wav', mime: 'audio/wav', category: 'audio', label: 'WAV audio', aliases: ['audio/x-wav', 'audio/wave', 'audio/vnd.wave'] },
  ogg: { format: 'ogg', mime: 'audio/ogg', category: 'audio', label: 'Ogg audio', aliases: ['audio/x-ogg', 'application/ogg', 'audio/vorbis'] },
  opus: { format: 'opus', mime: 'audio/opus', category: 'audio', label: 'Opus audio', aliases: ['audio/ogg; codecs=opus'] },
  m4a: { format: 'm4a', mime: 'audio/mp4', category: 'audio', label: 'M4A audio', aliases: ['audio/m4a', 'audio/x-m4a'] },
  aac: { format: 'aac', mime: 'audio/aac', category: 'audio', label: 'AAC audio', aliases: ['audio/x-aac', 'audio/aacp'] },
  flac: { format: 'flac', mime: 'audio/flac', category: 'audio', label: 'FLAC audio', aliases: ['audio/x-flac'] },
  wma: { format: 'wma', mime: 'audio/x-ms-wma', category: 'audio', label: 'WMA audio', aliases: ['audio/wma'] },
  amr: { format: 'amr', mime: 'audio/amr', category: 'audio', label: 'AMR audio', aliases: ['audio/x-amr'] },
  aiff: { format: 'aiff', mime: 'audio/aiff', category: 'audio', label: 'AIFF audio', aliases: ['audio/x-aiff', 'audio/aif'] },

  // ── documents & archives ────────────────────────────────────────────────
  pdf: { format: 'pdf', mime: 'application/pdf', category: 'document', label: 'PDF document', aliases: ['application/x-pdf'] },
  doc: { format: 'doc', mime: 'application/msword', category: 'document', label: 'Word 97-2003 document', aliases: ['application/vnd.ms-word'] },
  docx: { format: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', category: 'document', label: 'Word document', aliases: ['application/docx'] },
  xls: { format: 'xls', mime: 'application/vnd.ms-excel', category: 'document', label: 'Excel 97-2003 spreadsheet', aliases: ['application/x-msexcel'] },
  xlsx: { format: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', category: 'document', label: 'Excel spreadsheet', aliases: [] },
  ppt: { format: 'ppt', mime: 'application/vnd.ms-powerpoint', category: 'document', label: 'PowerPoint 97-2003 presentation', aliases: ['application/mspowerpoint'] },
  pptx: { format: 'pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', category: 'document', label: 'PowerPoint presentation', aliases: [] },
  zip: { format: 'zip', mime: 'application/zip', category: 'archive', label: 'ZIP archive', aliases: ['application/x-zip-compressed', 'application/x-zip', 'multipart/x-zip'] },
  rar: { format: 'rar', mime: 'application/vnd.rar', category: 'archive', label: 'RAR archive', aliases: ['application/x-rar-compressed', 'application/x-rar'] },
  '7z': { format: '7z', mime: 'application/x-7z-compressed', category: 'archive', label: '7-Zip archive', aliases: [] },
  csv: { format: 'csv', mime: 'text/csv', category: 'text', label: 'CSV file', aliases: ['application/csv', 'text/comma-separated-values'] },
  json: { format: 'json', mime: 'application/json', category: 'text', label: 'JSON file', aliases: ['text/json'] },
  txt: { format: 'txt', mime: 'text/plain', category: 'text', label: 'Plain text', aliases: ['text/x-plain'] },
});

/** Extension → format id. Multiple extensions may share one format. */
const EXTENSION_TO_FORMAT = Object.freeze({
  jpg: 'jpeg', jpeg: 'jpeg', jpe: 'jpeg', jfif: 'jpeg',
  png: 'png', gif: 'gif', webp: 'webp', bmp: 'bmp', dib: 'bmp',
  tif: 'tiff', tiff: 'tiff',
  heic: 'heic', heif: 'heif', hif: 'heif', avif: 'avif', ico: 'ico', cur: 'ico',
  mp4: 'mp4', m4v: 'm4v', mov: 'mov', qt: 'mov', webm: 'webm', mkv: 'mkv',
  avi: 'avi', wmv: 'wmv', '3gp': '3gp', '3g2': '3gp', mpeg: 'mpeg',
  mpg: 'mpeg', mpe: 'mpeg', ts: 'ts', mts: 'ts', m2ts: 'ts',
  mp3: 'mp3', wav: 'wav', ogg: 'ogg', oga: 'ogg', opus: 'opus', m4a: 'm4a',
  aac: 'aac', flac: 'flac', wma: 'wma', amr: 'amr', aif: 'aiff', aiff: 'aiff',
  pdf: 'pdf', doc: 'doc', docx: 'docx', xls: 'xls', xlsx: 'xlsx',
  ppt: 'ppt', pptx: 'pptx', zip: 'zip', rar: 'rar', '7z': '7z',
  csv: 'csv', json: 'json', txt: 'txt', text: 'txt', log: 'txt', md: 'txt',
});

/** Alternative MIME type → format id. */
const MIME_TO_FORMAT = Object.freeze(
  Object.values(FORMATS).reduce((acc, def) => {
    acc[def.mime] = def.format;
    for (const alias of def.aliases) acc[alias] = def.format;
    return acc;
  }, /** @type {Record<string,string>} */ ({}))
);

/**
 * Normalises a MIME type: lowercases it, drops parameters
 * (`; charset=utf-8`, `; codecs=opus`) and maps aliases to the canonical type.
 *
 * @param {string} mimeType
 * @returns {string} Canonical MIME type, or the cleaned input when unknown.
 */
function normaliseMimeType(mimeType) {
  if (typeof mimeType !== 'string') return '';
  const base = mimeType.split(';')[0].trim().toLowerCase();
  const format = Object.prototype.hasOwnProperty.call(MIME_TO_FORMAT, base)
    ? MIME_TO_FORMAT[base]
    : null;
  const definition = format ? FORMATS[format] : null;
  return definition ? definition.mime : base;
}

/**
 * Returns the lowercase extension of a filename without the dot.
 *
 * @param {string} filename
 * @returns {string}
 */
function extensionOf(filename) {
  if (typeof filename !== 'string') return '';
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(filename.trim());
  return match ? match[1].toLowerCase() : '';
}

/**
 * Resolves the format definition for a filename.
 *
 * @param {string} filename
 * @returns {FormatDefinition|null}
 */
function formatForFilename(filename) {
  const ext = extensionOf(filename);
  const format = EXTENSION_TO_FORMAT[ext];
  return format ? FORMATS[format] : null;
}

/**
 * Resolves the format definition for a MIME type (canonical or alias).
 *
 * @param {string} mimeType
 * @returns {FormatDefinition|null}
 */
function formatForMimeType(mimeType) {
  const format = MIME_TO_FORMAT[normaliseMimeType(mimeType)];
  return format ? FORMATS[format] : null;
}

/**
 * Canonical MIME type for a filename's extension.
 *
 * @param {string} filename
 * @returns {string|null}
 */
function mimeForFilename(filename) {
  const def = formatForFilename(filename);
  return def ? def.mime : null;
}

/**
 * Category for a MIME type: image | video | audio | document | archive | text.
 *
 * @param {string} mimeType
 * @returns {MediaCategory|null}
 */
function categoryForMimeType(mimeType) {
  const def = formatForMimeType(mimeType);
  if (def) return def.category;
  const normalised = normaliseMimeType(mimeType);
  if (normalised.startsWith('image/')) return 'image';
  if (normalised.startsWith('video/')) return 'video';
  if (normalised.startsWith('audio/')) return 'audio';
  if (normalised.startsWith('text/')) return 'text';
  return null;
}

/**
 * Returns true when the extension maps to a known format.
 *
 * @param {string} extension  Extension with or without a leading dot.
 * @returns {boolean}
 */
function isKnownExtension(extension) {
  const ext = String(extension || '').replace(/^\./, '').toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXTENSION_TO_FORMAT, ext);
}

/**
 * A flat, serialisable list of every format this pipeline understands. Used by
 * `describeSupport()` and by documentation generation, so the published list
 * can never drift from the code.
 *
 * @returns {Array<{ format: string, mime: string, category: MediaCategory, label: string, extensions: string[] }>}
 */
function listFormats() {
  return Object.values(FORMATS).map((def) => ({
    format: def.format,
    mime: def.mime,
    category: def.category,
    label: def.label,
    extensions: Object.keys(EXTENSION_TO_FORMAT)
      .filter((ext) => EXTENSION_TO_FORMAT[ext] === def.format),
  }));
}

/**
 * All extensions grouped by category, e.g. `{ image: ['jpg', ...] }`.
 *
 * @returns {Record<MediaCategory, string[]>}
 */
function extensionsByCategory() {
  /** @type {Record<string,string[]>} */
  const out = { image: [], video: [], audio: [], document: [], archive: [], text: [] };
  for (const [ext, format] of Object.entries(EXTENSION_TO_FORMAT)) {
    const def = FORMATS[format];
    if (def) out[def.category].push(ext);
  }
  for (const key of Object.keys(out)) out[key].sort();
  return /** @type {Record<MediaCategory, string[]>} */ (out);
}

module.exports = {
  FORMATS,
  EXTENSION_TO_FORMAT,
  MIME_TO_FORMAT,
  normaliseMimeType,
  extensionOf,
  formatForFilename,
  formatForMimeType,
  mimeForFilename,
  categoryForMimeType,
  isKnownExtension,
  listFormats,
  extensionsByCategory,
};
