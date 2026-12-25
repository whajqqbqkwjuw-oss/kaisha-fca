'use strict';

/**
 * @module stories
 * @description Facebook Stories: capability reporting only.
 *
 * ## Why there are no story operations here
 *
 * Stories are published through a separate composer of the facebook.com web
 * app (`CometStoryBucketRootQuery`, `ComposerStoryCreateMutation` variants for
 * stories) and read through story-viewer queries. Each of those is a persisted
 * GraphQL query identified by a `doc_id` that can only be observed inside a
 * logged-in browser session. This project has verified doc IDs for group feeds,
 * comments, reactions, member management and Messenger — but none for the story
 * composer or story viewer.
 *
 * Fabricating a `doc_id` would either fail opaquely or hit a different query,
 * and reporting an upload as published without confirmation is exactly the
 * behaviour this library refuses to ship. Messenger's *stories-like* surface
 * (`messenger_stories`) is also not reachable through the endpoints verified
 * here.
 *
 * Story *media* handling is fully supported by the media pipeline
 * (`src/media`): a photo or video can be validated and uploaded to Messenger.
 * Publishing it as a story requires the story composer, which is out of reach.
 */

const { NotSupportedError, ValidationError } = require('./errors');

/**
 * Story operations requested for this project and why they are unavailable.
 *
 * @type {Readonly<Record<string, { reason: string, partial?: string }>>}
 */
const UNSUPPORTED = Object.freeze({
  publishPhotoStory: {
    reason: 'The story composer is a persisted mutation whose doc_id is not in this codebase\'s verified set.',
    partial: 'Photo validation, resizing checks and upload are supported by client.media / client.api.sendMedia for Messenger.',
  },
  publishVideoStory: {
    reason: 'Same composer limitation as photo stories.',
    partial: 'Video validation, duration/dimension checks and upload are supported by client.media / client.api.sendMedia for Messenger.',
  },
  getStories: {
    reason: 'The story viewer (tray and viewer queries) is not verified here.',
  },
  getStoryDetails: {
    reason: 'Story details are served by the same unverified viewer query.',
  },
  reactToStory: {
    reason: 'Story reactions use a story-scoped mutation that is not verified here.',
  },
  replyToStory: {
    reason: 'Replying to a story is a Messenger message to the story author; use client.api.sendMessage with the story context yourself once you have its ID. Story IDs are not retrievable through verified queries.',
  },
  deleteOwnStory: {
    reason: 'Deleting a story needs the story ID from the unverified viewer query and a story-scoped mutation.',
  },
  getStoryInsights: {
    reason: 'Insights are not exposed on the facebook.com web surface.',
  },
});

/**
 * Creates the Stories capability object.
 *
 * @returns {object}
 */
function createStoriesAPI() {
  return {
    /**
     * Whether this library can publish or read stories.
     *
     * @returns {{ supported: boolean, reason: string, operations: string[], mediaSupport: string }}
     */
    availability() {
      return {
        supported: false,
        reason: 'Story publishing and viewing require persisted GraphQL queries whose doc_ids are not verified in this project.',
        operations: Object.keys(UNSUPPORTED),
        mediaSupport: 'Story media itself is fully supported by the media pipeline: validate with client.media.prepare() and upload with client.api.uploadMedia().',
      };
    },

    /**
     * Throws a typed error for a story operation.
     *
     * @param {keyof typeof UNSUPPORTED} operation
     * @returns {never}
     */
    unsupported(operation) {
      const entry = UNSUPPORTED[operation];
      if (!entry) {
        throw new ValidationError(`Unknown story operation "${operation}"`, { field: 'operation' });
      }
      throw new NotSupportedError(operation, {
        reason: entry.reason,
        alternatives: entry.partial ? [entry.partial] : [],
      });
    },

    UNSUPPORTED,
  };
}

module.exports = { createStoriesAPI, UNSUPPORTED };
