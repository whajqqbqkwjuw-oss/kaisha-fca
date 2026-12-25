'use strict';

/**
 * Example: Universal media send
 *
 * Sends any supported file through the media pipeline: the bytes are sniffed,
 * validated, streamed to Facebook and only reported as sent when Facebook
 * confirms a message ID.
 *
 * Usage:
 *   EMAIL=you@example.com PASSWORD=secret \
 *     THREAD_ID=<thread_id> \
 *     MEDIA="./photo.heic,https://example.com/clip.mp4,/path/report.pdf" \
 *     CAPTION="From the trip" \
 *     node examples/send-media.js
 */

const { login } = require('../src/index');

async function main() {
  const { EMAIL, PASSWORD, THREAD_ID: threadID, MEDIA, CAPTION } = process.env;

  if (!EMAIL || !PASSWORD || !threadID || !MEDIA) {
    console.error('Set EMAIL, PASSWORD, THREAD_ID and MEDIA (comma-separated paths or URLs).');
    process.exit(1);
  }

  const sources = MEDIA.split(',').map((entry) => entry.trim()).filter(Boolean);

  const client = await login({ email: EMAIL, password: PASSWORD });

  // Inspect before sending: format, category, size, dimensions/duration.
  for (const source of sources) {
    const report = await client.media.validate(source);
    console.log(
      `${source}\n  → ${report.format} (${report.mimeType}) · ${report.category} · ` +
      `${(report.size / 1024).toFixed(1)} KiB` +
      (report.image ? ` · ${report.image.width}x${report.image.height}` : '') +
      (report.video ? ` · ${report.video.durationMs} ms` : '') +
      (report.warnings.length ? `\n  warnings: ${report.warnings.join('; ')}` : ''),
    );
  }

  const result = await client.api.sendMedia(threadID, sources, {
    caption: CAPTION || '',
    onProgress: ({ filename, uploaded, total, percent }) => {
      process.stdout.write(`\r${filename}: ${percent}% (${uploaded}/${total} bytes)`);
    },
  });

  process.stdout.write('\n');
  console.log(`Sent. Message ID: ${result.messageID}`);
  for (const attachment of result.attachments) {
    console.log(`  ${attachment.filename} → ${attachment.attachmentType} ${attachment.attachmentID}`);
  }

  process.exit(0);
}

main().catch((err) => {
  // UploadError carries the status code and the phase that failed.
  console.error(`${err.name} [${err.code || 'no-code'}]: ${err.message}`);
  if (err.partialUploads) {
    console.error('Already uploaded before the failure:', err.partialUploads.map((a) => a.filename).join(', '));
  }
  process.exit(1);
});
