'use strict';

/**
 * @module pages
 * @description Facebook Page management: capability reporting only.
 *
 * ## Why there are no page operations here
 *
 * Kaisha drives the same undocumented web (Relay) GraphQL endpoint the
 * facebook.com front end uses. Page administration (publishing as a page,
 * editing page info, reading page insights, moderating page comments, page
 * notifications) is served by *persisted queries* whose `doc_id` values are
 * only obtainable from a logged-in Page admin's browser session. None of them
 * are available in this project's research sources, and this library
 * deliberately does not invent identifiers:
 *
 * - A guessed `doc_id` is rejected by Facebook with an opaque error at best. At
 *   worst it can collide with a different persisted query and perform an
 *   unrelated mutation under the user's account.
 * - Publishing "as a page" additionally requires an actor switch
 *   (`actor_id` set to the page ID with a page-scoped token). Without a
 *   verified mutation, sending `actor_id = <pageID>` from a personal session
 *   does not work, and pretending otherwise would be a false success claim.
 *
 * The official, supported route for Page management is the **Facebook Graph
 * API** with a Page access token (`POST /{page-id}/feed`, `GET /{page-id}/
 * insights`, …). That is a different API from the one this library drives; see
 * `docs/facebook-capabilities.md` for the mapping of each requested page
 * operation to that API.
 *
 * Calling `unsupported(...)` throws a typed `NotSupportedError` so an
 * application can report the gap precisely instead of silently doing nothing.
 */

const { NotSupportedError, ValidationError } = require('./errors');

/**
 * Page operations requested for this project, each with the reason it cannot be
 * served by the web GraphQL surface this library drives.
 *
 * @type {Readonly<Record<string, { reason: string, graphAPIAvailable: boolean }>>}
 */
const UNSUPPORTED = Object.freeze({
  getManagedPages: {
    reason: 'Listing pages the account manages needs a page-scoped query whose doc_id is not in this codebase\'s verified set.',
    graphAPIAvailable: true,
  },
  getPageInfo: {
    reason: 'No verified page query exists; public page details can be read from the page\'s HTML, but that is scraping, not an API this library guarantees.',
    graphAPIAvailable: true,
  },
  updatePageInfo: {
    reason: 'Page profile editing is app-only on the web surface; no verified mutation exists.',
    graphAPIAvailable: true,
  },
  publishPagePost: {
    reason: 'Publishing as a page requires a page-scoped actor switch and a verified composer mutation; neither is available here.',
    graphAPIAvailable: true,
  },
  uploadPageMedia: {
    reason: 'Page media uploads use the same actor switch as publishing, so they are unavailable for the same reason.',
    graphAPIAvailable: true,
  },
  getPagePosts: {
    reason: 'Page feeds are served by a persisted query whose doc_id is not in this codebase\'s verified set.',
    graphAPIAvailable: true,
  },
  getPageInsights: {
    reason: 'Insights are not exposed on the facebook.com web surface at all.',
    graphAPIAvailable: true,
  },
  moderatePageComments: {
    reason: 'Page comment moderation uses page-scoped mutations that are not verified here.',
    graphAPIAvailable: true,
  },
  getPageNotifications: {
    reason: 'Page notifications are rendered by a page-scoped query that is not verified here.',
    graphAPIAvailable: true,
  },
});

/**
 * Creates the Pages capability object.
 *
 * @returns {object}
 */
function createPagesAPI() {
  return {
    /**
     * Whether this library can perform page operations.
     *
     * @returns {{ supported: boolean, reason: string, operations: string[], graphAPI: string }}
     */
    availability() {
      return {
        supported: false,
        reason: 'Facebook Page management is not available through the web GraphQL surface this library drives. '
          + 'Every page operation needs a page-scoped access token and a verified persisted query.',
        operations: Object.keys(UNSUPPORTED),
        graphAPI: 'Use the Facebook Graph API with a Page access token; see docs/facebook-capabilities.md.',
      };
    },

    /**
     * Throws a typed error for a page operation.
     *
     * @param {keyof typeof UNSUPPORTED} operation
     * @returns {never}
     */
    unsupported(operation) {
      const entry = UNSUPPORTED[operation];
      if (!entry) {
        throw new ValidationError(`Unknown page operation "${operation}"`, { field: 'operation' });
      }
      throw new NotSupportedError(operation, {
        reason: entry.reason,
        alternatives: entry.graphAPIAvailable ? ['Facebook Graph API with a Page access token'] : [],
      });
    },

    UNSUPPORTED,
  };
}

module.exports = { createPagesAPI, UNSUPPORTED };
