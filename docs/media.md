# Universal media support

Kaisha FCA validates and uploads media through one pipeline (`src/media/`). The
pipeline detects a file's real type from its **bytes**, checks that the file is
complete and within limits, then streams it to Facebook's Messenger upload
endpoint. It never converts a file unless you explicitly ask for a conversion,
and it never reports success unless Facebook returns an attachment ID.

```js
const { login } = require('kaisha-fca');

const client = await login({ email, password });

// One file, one call: validated, uploaded, sent, confirmed.
const { messageID, attachments } = await client.api.sendMedia(
  threadID,
  './photos/boracay.heic',
  { caption: 'Sunset at White Beach' },
);
```

## Where the pipeline lives

| Module | Responsibility |
|---|---|
| `src/media/mime.js` | Format registry: extensions, MIME types, categories |
| `src/media/detect.js` | Signature sniffing, ambiguity handling, completeness checks |
| `src/media/image.js` | PNG/JPEG/GIF/BMP/WebP/ICO/TIFF/HEIC/HEIF/AVIF structure |
| `src/media/video.js` | ISO-BMFF (mp4/mov/m4v/3gp), Matroska/WebM, AVI, MPEG-TS, MPEG-PS |
| `src/media/audio.js` | MP3, WAV, FLAC, Ogg/Opus, M4A, ADTS AAC, AMR, AIFF, WMA |
| `src/media/validate.js` | The five-stage validation pipeline and size limits |
| `src/media/sources.js` | Path / Buffer / stream / remote URL inputs, spooling, byte caps |
| `src/media/upload.js` | Streaming multipart upload, progress, bounded retries |
| `src/media/conversion.js` | **Opt-in** ffmpeg / ImageMagick conversion |
| `src/media/cleanup.js` | Temporary file store with process-exit cleanup |

## Usage

### Send media

```js
// Buffers, streams, local paths and https URLs are all accepted.
await client.api.sendMedia(threadID, [
  './clip.mp4',
  'https://example.com/report.pdf',
  { buffer: pngBytes, filename: 'chart.png', mimeType: 'image/png' },
], {
  caption: 'Quarterly pack',
  onProgress: ({ filename, uploaded, total, percent }) => {
    process.stdout.write(`\r${filename}: ${percent}% (${uploaded}/${total})`);
  },
});
```

`sendMedia` throws when Facebook does not confirm the message. If some files
upload and a later one is rejected, the rejection is thrown with
`error.partialUploads` describing what did succeed — the message is never sent
in that case.

### Upload without sending

```js
const attachments = await client.api.uploadMedia(['./photo.jpg']);
// [{ attachmentID: '…', attachmentType: 'image', mimeType: 'image/jpeg', … }]
```

### Validate before sending

```js
const report = await client.media.validate('./video.mkv');
// {
//   format: 'mkv', mimeType: 'video/x-matroska', category: 'video',
//   size: 1834200, complete: true, warnings: [],
//   video: { width: 1280, height: 720, durationMs: 15000, videoCodec: 'vp9' }
// }
```

`client.media.prepare()` returns a `PreparedMedia` with a `cleanup()` method; the
pipeline's own send/upload calls always release temp files, including on
failure.

### Ask what this build supports

```js
const caps = client.media.capabilities();
caps.formats;    // 43 formats with MIME types, categories and extensions
caps.limits;     // per-category byte limits, 25 attachments, pixel caps
caps.conversion; // { available, tool: 'ffmpeg' | 'convert' | null, targets }
caps.rendering;  // { image: { inline: [...], unverified: [...] }, … }
```

## Supported formats

Detection is signature-based, so a ZIP renamed to `.jpg` is still a ZIP.

| Category | Formats | Inline rendering |
|---|---|---|
| Image | jpeg, png, gif, webp, bmp, tiff, ico, heic, heif, avif | jpeg, png, gif, webp are known-inline; the rest are **unverified** |
| Video | mp4, mov, m4v, 3gp, webm, mkv, avi, wmv, mpeg, ts | mp4, mov, m4v known-inline; the rest **unverified** |
| Audio | mp3, m4a, aac, wav, ogg, opus, flac, wma, amr, aiff | mp3, m4a, aac, wav, ogg, opus known-inline; the rest **unverified** |
| Document | pdf, doc, docx, xls, xlsx, ppt, pptx, zip, rar, 7z, csv, json, txt | Attached as files |

"Unverified" means Kaisha can validate the bytes and upload the file, but
Facebook's in-thread rendering for that format has **not** been verified against
a live account. `capabilities().rendering` reports this split per category, and
the library never upgrades a format to "supported inline" without evidence.

Anything outside the table above is rejected with `UnsupportedFormatError`
(an `UnsupportedFormatError.supported` list is attached), rather than being
uploaded and failing at Facebook's discretion.

## Validation rules

A file must pass all five stages:

1. **Detected** — the signature matches a known format (not the extension).
2. **Complete** — container trailers/mandatory boxes are present. Truncated
   PNG/JPEG/GIF/PDF/ZIP/MP4 files are rejected with `MEDIA_TRUNCATED`.
3. **Size** — within the per-category limit (25 MiB by default) and non-empty.
4. **Structurally sound** — images must expose real dimensions, videos a track,
   audio a decodable header. Failures raise `MEDIA_CORRUPT`.
5. **Consistent** — declared MIME type and extension must agree with the bytes.
   `allowMimeMismatch: true` downgrades these to warnings instead.

Multi-attachment sends are capped at 25 files, matching Messenger.

## Conversion (opt-in only)

Nothing is converted automatically: the original bytes, format and quality are
preserved whenever Facebook accepts them.

```js
// Only when you explicitly ask:
await client.api.sendMedia(threadID, './scan.tiff', { convert: 'jpeg' });
```

Conversion requires a real converter: `FFMPEG_PATH`, `ffmpeg` on `PATH`, or
ImageMagick (`magick` / `convert`, images only). If none is installed,
`UnsupportedFormatError` names the missing tool — Kaisha never claims a
conversion happened. Output is re-sniffed and rejected if it is not the
requested format (`MEDIA_CONVERSION_MISMATCH`).

## Reliability details

- **Streaming**: files are never read fully into memory for upload. Small
  buffers stay in memory, larger ones are spooled to a private temp directory.
- **Retries**: HTTP 429 and 5xx responses are retried with bounded, jittered
  backoff (`uploadOptions.maxAttempts`, default 3). 4xx is never retried.
- **Confirmation**: an upload is successful only when Facebook returns an ID in
  the category the file belongs to. A response without an ID, or with a
  different category's ID, throws `UploadError`.
- **Cleanup**: every temp file is released in a `finally` block; the temp store
  also cleans up on process exit.
- **No memory leaks**: streams are destroyed on failure paths, and the retry
  backoff keeps the event loop alive so an awaited upload cannot be abandoned.

## Errors

| Class | Code | When |
|---|---|---|
| `UnsupportedFormatError` | `MEDIA_UNSUPPORTED_FORMAT` | Signature is not a supported format |
| `MediaValidationError` | `MEDIA_EMPTY`, `MEDIA_TOO_LARGE`, `MEDIA_TRUNCATED`, `MEDIA_CORRUPT`, `MEDIA_MIME_MISMATCH`, `MEDIA_EXTENSION_MISMATCH`, `MEDIA_CATEGORY_MISMATCH`, `MEDIA_TOO_MANY_ATTACHMENTS` | A validation stage failed |
| `UploadError` | `MEDIA_UPLOAD_FAILED` | Upload rejected, unconfirmed, or retries exhausted |
| `MediaError` | `MEDIA_SOURCE_*`, `MEDIA_URL_*`, `MEDIA_CONVERSION_*` | Source resolution or conversion failed |

All of them extend `KaishaError` and expose `toJSON()` for structured logging.
