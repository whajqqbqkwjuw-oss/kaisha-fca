'use strict';

/**
 * Example: Media capabilities report
 *
 * Shows every format this build recognises, the upload limits, whether a
 * converter is installed, and which formats are known to render inline in
 * Messenger versus unverified.
 *
 * No login is needed: detection and validation are pure functions.
 *
 * Usage:
 *   node examples/media-capabilities.js
 *   node examples/media-capabilities.js ./photo.heic      # validate one file
 */

const fs = require('fs');
const { createMediaPipeline } = require('../src/index');

async function main() {
  const media = createMediaPipeline();
  const caps = media.capabilities();

  console.log(`${caps.project} — media capabilities\n`);
  console.log(`Formats recognised: ${caps.formats.length}`);
  console.log(`Max attachments per message: ${caps.limits.maxAttachmentsPerMessage}`);
  console.log(`Per-format size limit: ${(caps.limits.maxBytes.image / 1024 / 1024).toFixed(0)} MiB`);
  console.log(
    `Converter: ${caps.conversion.available ? `${caps.conversion.tool} (${caps.conversion.targets.length} targets)` : 'none installed — conversion disabled'}`,
  );

  console.log('\nFormats by category:');
  for (const [category, extensions] of Object.entries(caps.extensionsByCategory)) {
    console.log(`  ${category.padEnd(9)} ${extensions.join(', ')}`);
  }

  console.log('\nIn-thread rendering:');
  for (const [category, entry] of Object.entries(caps.rendering)) {
    if (typeof entry === 'string') continue; // the explanatory note
    console.log(`  ${category.padEnd(9)} inline: ${entry.inline.join(', ') || '(none)'}`);
    console.log(`  ${''.padEnd(9)} unverified: ${entry.unverified.join(', ') || '(none)'}`);
  }

  const file = process.argv[2];
  if (file) {
    console.log(`\nValidating ${file} …`);
    try {
      const report = await media.validate(file);
      console.log(JSON.stringify(report, null, 2));
    } catch (err) {
      console.error(`${err.name} [${err.code}]: ${err.message}`);
      if (err.supported) console.error('Supported formats:', err.supported.join(', '));
      process.exitCode = 1;
    }
  } else if (!fs.existsSync('package.json')) {
    console.warn('\n(no package.json here — pass a file path to validate one)');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
