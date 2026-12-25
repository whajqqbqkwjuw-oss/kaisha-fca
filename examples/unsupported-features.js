'use strict';

/**
 * Example: Honest capability reporting
 *
 * Pages and Stories cannot be driven through the facebook.com web surface this
 * library uses. Instead of silently doing nothing (or pretending), Kaisha
 * exposes typed capability objects that explain the gap and point at the
 * supported route.
 *
 * No login is required.
 *
 * Usage:
 *   node examples/unsupported-features.js
 */

const { createPagesAPI, createStoriesAPI, NotSupportedError } = (() => {
  const pages = require('../src/pages');
  const stories = require('../src/stories');
  const errors = require('../src/errors');
  return {
    createPagesAPI: pages.createPagesAPI,
    createStoriesAPI: stories.createStoriesAPI,
    NotSupportedError: errors.NotSupportedError,
  };
})();

function describe(label, capability) {
  const availability = capability.availability();
  console.log(`\n${label}: supported=${availability.supported}`);
  console.log(`  ${availability.reason}`);
  console.log(`  Operations covered: ${availability.operations.join(', ')}`);
  return availability;
}

function main() {
  const pages = createPagesAPI();
  const stories = createStoriesAPI();

  const pageAvailability = describe('Pages', pages);
  console.log(`  Supported route: ${pageAvailability.graphAPI}`);

  const storyAvailability = describe('Stories', stories);
  console.log(`  Media: ${storyAvailability.mediaSupport}`);

  // Asking for an unsupported operation fails loudly and precisely.
  for (const [capability, operation] of [[pages, 'publishPagePost'], [stories, 'publishPhotoStory']]) {
    try {
      capability.unsupported(operation);
    } catch (err) {
      if (err instanceof NotSupportedError) {
        console.log(`\n${operation}:`);
        console.log(`  code: ${err.code}`);
        console.log(`  reason: ${err.reason}`);
        console.log(`  alternatives: ${err.alternatives.join('; ') || '(none)'}`);
      } else {
        throw err;
      }
    }
  }
}

try {
  main();
} catch (err) {
  console.error(err);
  process.exit(1);
}
