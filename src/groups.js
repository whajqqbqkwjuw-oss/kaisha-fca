'use strict';

/**
 * @module groups
 * @description Facebook Groups administration through the web (Relay) GraphQL
 * endpoints.
 *
 * Every operation here is one Facebook's own web client performs; the doc IDs
 * live in `src/graphql.js`. Operations Facebook's web client has no endpoint
 * for are reported through `NotSupportedError` (see `UNSUPPORTED`) instead of
 * being emulated or silently redirected.
 *
 * Permission model:
 * - Privileged operations (approvals, removals, invites, group settings,
 *   pin/unpin) call `permissions(groupID)` first by default and throw
 *   `PermissionError` when Facebook says the viewer is not an admin.
 * - Facebook's web payload does not expose a moderator flag, so Kaisha never
 *   claims moderator rights. When the role cannot be determined the result
 *   carries `permissionVerified: false` rather than pretending otherwise.
 *
 * @typedef {object} GroupPermissions
 * @property {boolean|null} isAdmin      `null` when Facebook did not say.
 * @property {boolean|null} isMember
 * @property {string|null}  viewerJoinState
 * @property {null}         isModerator  Always `null`: Facebook does not expose it.
 * @property {number}       checkedAt
 */

const {
  GraphQLRequestError,
  PermissionError,
  NotSupportedError,
  ValidationError,
} = require('./errors');
const {
  createRelayClient,
  collectNodes,
  findByKey,
  attributionID,
  feedbackID,
  commentFeedbackID,
  storyID,
  getGUID,
} = require('./graphql');

/** Facebook's `feedback_reaction_id` values, as sent by the web client. */
const REACTIONS = Object.freeze({
  LIKE: '1635855486666999',
  LOVE: '1678524932434102',
  HAHA: '115940658764963',
  WOW: '478547315650144',
  SAD: '908563459236466',
  ANGRY: '444813342392137',
  CARE: '613557422527858',
});

/**
 * Operations Kaisha deliberately does not implement, with the reason. Exposed
 * so applications can report capability honestly instead of guessing.
 */
const UNSUPPORTED = Object.freeze({
  assignModerator: {
    reason: 'Facebook\'s web client has no moderator-assignment endpoint; only the mobile apps can change moderator roles.',
    alternatives: [],
  },
  removeModerator: {
    reason: 'Facebook\'s web client has no moderator-assignment endpoint; only the mobile apps can change moderator roles.',
    alternatives: [],
  },
  assignAdmin: {
    reason: 'Admin changes are only available through the Facebook app, not the web GraphQL surface this library drives.',
    alternatives: [],
  },
  banList: {
    reason: 'No web query exposes the group ban list.',
    alternatives: ['blockMember'],
  },
  unban: {
    reason: 'No web mutation exposes unbanning a group member.',
    alternatives: [],
  },
  lockComments: {
    reason: 'Post-level comment locking has no web mutation.',
    alternatives: ['deletePost'],
  },
  reportedPosts: {
    reason: 'The admin home moderation queue has no reachable web query.',
    alternatives: ['posts', 'deletePost'],
  },
  pendingPosts: {
    reason: 'Approving an author\'s pending post has no web mutation; only membership requests can be approved.',
    alternatives: ['approveJoinRequest', 'declineJoinRequest'],
  },
  membershipQuestions: {
    reason: 'Membership questions can only be edited in the Facebook app.',
    alternatives: [],
  },
  groupSettings: {
    reason: 'Only name, description and discoverability are exposed on the web; other settings are app-only.',
    alternatives: ['updateInfo'],
  },
});

/** @param {string} id */
function requireID(id, field) {
  const value = typeof id === 'number' ? String(id) : id;
  if (typeof value !== 'string' || !/^\d{1,32}$/.test(value.trim())) {
    throw new ValidationError(`${field} must be a numeric Facebook ID`, { field });
  }
  return value.trim();
}

/** @param {unknown} text @param {string} field */
function requireText(text, field) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new ValidationError(`${field} must be a non-empty string`, { field });
  }
  return text;
}

/**
 * Resolves a reaction name (or raw ID) to Facebook's `feedback_reaction_id`.
 *
 * @param {string|null} reaction
 * @returns {string} `"0"` removes the current reaction, matching the web client.
 */
function resolveReaction(reaction) {
  if (reaction === null || reaction === undefined || reaction === '') return '0';
  const raw = String(reaction);
  if (REACTIONS[raw.toUpperCase()]) return REACTIONS[raw.toUpperCase()];
  if (/^\d+$/.test(raw)) return raw;
  throw new ValidationError(
    `Unknown reaction "${reaction}" — use one of ${Object.keys(REACTIONS).join(', ')} or null to remove`,
    { field: 'reaction' },
  );
}

/**
 * Converts a feed story node into the documented post shape.
 *
 * @param {object} story
 * @returns {object}
 */
function formatPost(story) {
  const actor = (story.actors && story.actors[0]) || {};
  const message = findByKey(story, 'message');
  const creationTime = findByKey(story, 'creation_time');
  const url = findByKey(story, 'wwwURL');
  const reactions = findByKey(story, 'reaction_count');
  const comments = findByKey(story, 'total_comment_count');
  const shares = findByKey(story, 'share_count');

  return {
    postID: story.post_id ? String(story.post_id) : null,
    groupID: story.to && story.to.id ? String(story.to.id) : null,
    authorID: actor.id ? String(actor.id) : null,
    authorName: actor.name || null,
    body: (message && message.text) || '',
    timestamp: creationTime != null ? creationTime * 1000 : null,
    url: url || null,
    reactionCount: reactions && reactions.count != null ? reactions.count : null,
    commentCount: comments != null ? comments : null,
    shareCount: shares && shares.count != null ? shares.count : null,
    isPinned: Boolean(findByKey(story, 'is_pinned') || findByKey(story, 'has_viewer_pinned')),
  };
}

/**
 * Extracts the first `page_info` object from parsed documents.
 *
 * @param {Array<object>} documents
 * @param {string|null} [pathHint]
 * @returns {{ endCursor: string|null, hasNextPage: boolean }|null}
 */
function firstPageInfo(documents, pathHint = null) {
  let info = null;
  for (const doc of documents) {
    info = collectNodes(doc, (node) => (
      node.page_info
      && (node.page_info.end_cursor !== undefined || node.page_info.has_next_page !== undefined)
    ))[0];
    if (info) break;
    if (pathHint && Array.isArray(doc && doc.path) && doc.path.includes(pathHint) && doc.data && doc.data.page_info) {
      info = { page_info: doc.data.page_info };
      break;
    }
  }
  if (!info || !info.page_info) return null;
  return {
    endCursor: info.page_info.end_cursor != null ? info.page_info.end_cursor : null,
    hasNextPage: Boolean(info.page_info.has_next_page),
  };
}

/**
 * Parses the About page's server-rendered member count.
 *
 * @param {string} text  e.g. `"353,212 total members"` or `"353.2K"`.
 * @returns {number|null}
 */
function parseCount(text) {
  if (!text) return null;
  // The suffix must not be the first letter of a word ("12,345 members"): the
  // negative lookahead rejects "m" when it continues into "members".
  const match = /([\d.,]+)\s*([KMB])?(?![a-z])/i.exec(String(text));
  if (!match) return null;
  let value = parseFloat(match[1].replace(/,/g, ''));
  if (Number.isNaN(value)) return null;
  const suffix = (match[2] || '').toUpperCase();
  if (suffix === 'K') value *= 1_000;
  else if (suffix === 'M') value *= 1_000_000;
  else if (suffix === 'B') value *= 1_000_000_000;
  return Math.round(value);
}

/**
 * Creates the Groups API.
 *
 * @param {object} deps
 * @param {object} deps.session
 * @param {{ get: Function, post: Function }} deps.httpClient
 * @param {object} deps.logger
 * @param {object} [deps.relay]  Pre-built Relay client (used by tests).
 * @returns {object} Groups API.
 */
function createGroupsAPI({ session, httpClient, logger, relay }) {
  const relayClient = relay || createRelayClient({ session, httpClient, logger });
  const log = logger || { debug() {}, warn() {}, error() {} };

  /**
   * Reads the viewer's role in a group.
   *
   * @param {string} groupID
   * @returns {Promise<GroupPermissions>}
   */
  async function permissions(groupID) {
    const id = requireID(groupID, 'groupID');
    const documents = await relayClient.post('groupInfo', {
      groupID: id,
      inviteShortLinkKey: null,
      isChainingRecommendationUnit: false,
      scale: 1,
    });

    const nodes = collectNodes(documents, (node) => (
      (node.__typename === 'Group' || node.id !== undefined) && String(node.id) === id
    ));
    if (nodes.length === 0) {
      throw new GraphQLRequestError(
        `getGroupInfo: Facebook's response contained no group node for ${id}`,
        { operation: 'CometGroupRootQuery' },
      );
    }

    const has = (key) => nodes.some((node) => node[key] !== undefined && node[key] !== null);
    const first = (key) => {
      for (const node of nodes) {
        if (node[key] !== undefined && node[key] !== null) return node[key];
      }
      return null;
    };

    const viewerJoinState = first('viewer_join_state');
    const isAdmin = has('if_viewer_can_see_admin_home') || has('if_viewer_can_see_admin_left_hand_rail')
      ? true
      : (first('viewer_is_admin') === false ? false : null);

    return {
      isAdmin,
      isMember: first('is_viewer_member') != null ? Boolean(first('is_viewer_member')) : viewerJoinState === 'MEMBER',
      viewerJoinState: viewerJoinState || null,
      // Facebook's web payload exposes no moderator flag. Never fabricated.
      isModerator: null,
      checkedAt: Date.now(),
    };
  }

  /**
   * Guards a privileged operation.
   *
   * @param {string} operation
   * @param {string} groupID
   * @param {object} [options={}]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ permissionVerified: boolean, permissions: GroupPermissions|null }>}
   */
  async function guard(operation, groupID, options = {}) {
    if (options.verifyPermissions === false) {
      return { permissionVerified: false, permissions: null };
    }
    const perms = await permissions(groupID);
    if (perms.isAdmin === false) {
      throw new PermissionError(
        `${operation}: the logged-in account is not an admin of group ${groupID}. ` +
        'Kaisha will not attempt admin actions as a non-admin.',
        { operation, requiredRole: 'admin' },
      );
    }
    if (perms.isAdmin === null) {
      log.warn(`${operation}: Facebook did not expose an admin flag for group ${groupID}; permission could not be verified`);
      return { permissionVerified: false, permissions: perms };
    }
    return { permissionVerified: true, permissions: perms };
  }

  /**
   * Group name, description, privacy and (when reachable) member count.
   *
   * The GraphQL payload does not carry the member count, so it is read from the
   * server-rendered About page as a documented fallback.
   *
   * @param {string} groupID
   * @returns {Promise<object>}
   */
  async function info(groupID) {
    const id = requireID(groupID, 'groupID');

    const [root, layout] = await Promise.all([
      relayClient.post('groupInfo', {
        groupID: id,
        inviteShortLinkKey: null,
        isChainingRecommendationUnit: false,
        scale: 1,
      }),
      relayClient.post('groupLayout', { groupID: id, scale: 1 }).catch((err) => {
        log.warn(`getGroupInfo: layout query failed (${err.message})`);
        return [];
      }),
    ]);

    const nodes = collectNodes([...root, ...layout], (node) => (
      (node.__typename === 'Group' || node.id !== undefined) && String(node.id) === id
    ));
    if (nodes.length === 0) {
      throw new GraphQLRequestError(
        `getGroupInfo: Facebook's response contained no group node for ${id}`,
        { operation: 'CometGroupRootQuery' },
      );
    }

    const first = (key) => {
      for (const node of nodes) {
        if (node[key] !== undefined && node[key] !== null) return node[key];
      }
      return null;
    };
    const text = (value) => (value && typeof value.text === 'string' ? value.text : null);

    const privacy = first('privacy_info') || {};
    const discoverability = first('discoverability_info') || {};
    const descriptionEntities = first('description_with_entities');

    const result = {
      groupID: id,
      name: first('name'),
      url: first('url'),
      description: first('description') || text(descriptionEntities),
      privacy: text(privacy.title) || text(privacy.label),
      privacyDescription: text(privacy.description),
      discoverability: text(discoverability.title) || text(discoverability.label),
      discoverabilityDescription: text(discoverability.description),
      memberCount: first('approximate_member_count') || first('member_count'),
      memberCountText: null,
      isMember: first('is_viewer_member') != null ? Boolean(first('is_viewer_member')) : first('viewer_join_state') === 'MEMBER',
      viewerJoinState: first('viewer_join_state'),
      isAdmin: nodes.some((node) => node.if_viewer_can_see_admin_home != null || node.if_viewer_can_see_admin_left_hand_rail != null),
      subscribeStatus: first('subscribe_status'),
      isPinned: Boolean(first('has_viewer_pinned')),
      memberCountSource: null,
    };
    result.memberCountSource = result.memberCount != null ? 'graphql' : null;

    if (result.memberCount == null) {
      try {
        const res = await httpClient.get(`https://www.facebook.com/groups/${id}/about/`, {
          headers: {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'en-US,en;q=0.9',
          },
        });
        const html = typeof res.data === 'string' ? res.data : '';
        const exact = /"group_total_members_info_text":"([^"]+)"/.exec(html)
          || /"member_count_text":"([^"]+)"/.exec(html);
        const formatted = /"formatted_count_text":"([^"]+)"/.exec(html);
        if (exact || formatted) {
          result.memberCountText = exact ? exact[1] : formatted[1];
          result.memberCount = parseCount(result.memberCountText);
          result.memberCountSource = 'about-page';
        }
      } catch (err) {
        log.warn(`getGroupInfo: member-count fallback failed (${err.message})`);
      }
    }

    return result;
  }

  /**
   * Group rules, ordered by position.
   *
   * @param {string} groupID
   * @returns {Promise<Array<{ ruleID: string, position: number|null, title: string|null, description: string|null }>>}
   */
  async function rules(groupID) {
    const id = requireID(groupID, 'groupID');
    const documents = await relayClient.post('groupRules', { groupID: id, scale: 1 });
    const nodes = collectNodes(documents, (node) => node.__typename === 'GroupRule' && node.id);
    const seen = new Set();
    const parsed = [];
    for (const node of nodes) {
      const ruleID = String(node.id);
      if (seen.has(ruleID)) continue;
      seen.add(ruleID);
      parsed.push({
        ruleID,
        position: node.rule_position != null ? node.rule_position : null,
        title: node.rule_title || null,
        description: node.description || null,
      });
    }
    parsed.sort((a, b) => (a.position || 0) - (b.position || 0));
    return parsed;
  }

  /**
   * Searches group members. An empty query returns a sample of members.
   *
   * @param {string} groupID
   * @param {object} [options={}]
   * @param {string} [options.query='']
   * @param {number} [options.limit=20]
   * @returns {Promise<Array<{ userID: string, name: string|null, url: string|null, joinedText: string|null, city: string|null, profilePicture: string|null }>>}
   */
  async function members(groupID, options = {}) {
    const id = requireID(groupID, 'groupID');
    const limit = options.limit == null ? 20 : options.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ValidationError('limit must be an integer between 1 and 100', { field: 'limit' });
    }

    const documents = await relayClient.post('groupSearchMembers', {
      count: limit,
      cursor: options.cursor != null ? String(options.cursor) : null,
      groupID: id,
      query: String(options.query || ''),
      scale: 1,
      id,
    });

    const nodes = collectNodes(documents, (node) => node.node && node.node.id && node.node.name);
    const seen = new Set();
    const result = [];
    for (const entry of nodes) {
      const node = entry.node;
      const userID = String(node.id);
      if (seen.has(userID)) continue;
      seen.add(userID);
      result.push({
        userID,
        name: node.name || null,
        url: node.url || node.profile_url || null,
        joinedText: entry.join_status_text ? entry.join_status_text.text : null,
        city: node.bio_text ? node.bio_text.text : null,
        profilePicture: node.profile_picture ? node.profile_picture.uri : null,
      });
    }
    return result.slice(0, limit);
  }

  /**
   * Group feed posts.
   *
   * @param {string} groupID
   * @param {object} [options={}]
   * @param {number} [options.limit=10]
   * @param {string} [options.cursor]
   * @param {'CHRONOLOGICAL'|'TOP_POSTS'|'RECENT_ACTIVITY'} [options.sorting='CHRONOLOGICAL']
   * @returns {Promise<{ posts: object[], pageInfo: object|null }>}
   */
  async function posts(groupID, options = {}) {
    const id = requireID(groupID, 'groupID');
    const limit = options.limit == null ? 10 : options.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50', { field: 'limit' });
    }
    const sorting = options.sorting || 'CHRONOLOGICAL';
    if (!['CHRONOLOGICAL', 'TOP_POSTS', 'RECENT_ACTIVITY'].includes(sorting)) {
      throw new ValidationError('sorting must be CHRONOLOGICAL, TOP_POSTS or RECENT_ACTIVITY', { field: 'sorting' });
    }

    const documents = await relayClient.post('groupPosts', {
      count: limit,
      cursor: options.cursor != null ? String(options.cursor) : null,
      feedLocation: 'GROUP',
      feedType: 'DISCUSSION',
      feedbackSource: 0,
      filterTopicId: null,
      focusCommentID: null,
      id,
      privacySelectorRenderLocation: 'COMET_STREAM',
      referringStoryRenderLocation: null,
      renderLocation: 'group',
      scale: 1,
      sortingSetting: sorting,
      stream_initial_count: 1,
      useDefaultActor: false,
      youthIntegrityHostID: null,
    });

    const stories = collectNodes(documents, (node) => node.__isFeedUnit === 'Story' && node.post_id);
    const seen = new Set();
    const parsedPosts = [];
    for (const story of stories) {
      const postID = String(story.post_id);
      if (seen.has(postID)) continue;
      seen.add(postID);
      parsedPosts.push(formatPost(story));
    }
    return { posts: parsedPosts.slice(0, limit), pageInfo: firstPageInfo(documents, 'group_feed') };
  }

  /**
   * Publishes a text post to a group.
   *
   * @param {string} groupID
   * @param {string} message
   * @returns {Promise<{ postID: string|null, groupID: string, body: string, url: string|null, confirmed: boolean }>}
   */
  async function createPost(groupID, message) {
    const id = requireID(groupID, 'groupID');
    const text = requireText(message, 'message');
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('createPost requires a session with a user ID', { field: 'session' });

    const documents = await relayClient.post('createGroupPost', {
      input: {
        composer_entry_point: 'inline_composer',
        composer_source_surface: 'group',
        composer_type: 'group',
        logging: { composer_session_id: getGUID() },
        source: 'WWW',
        message: { ranges: [], text },
        with_tags_ids: null,
        inline_activities: [],
        text_format_preset_id: '0',
        group_flair: { flair_id: null },
        composed_text: {
          block_data: ['{}'],
          block_depths: [0],
          block_types: [0],
          blocks: [text],
          entities: ['[]'],
          entity_map: '{}',
          inline_styles: ['[]'],
        },
        navigation_data: {
          attribution_id_v2: attributionID('CometGroupDiscussionRoot.react'),
        },
        tracking: [null],
        event_share_metadata: { surface: 'newsfeed' },
        audience: { to_id: id },
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      feedLocation: 'GROUP',
      feedbackSource: 0,
      focusCommentID: null,
      gridMediaWidth: null,
      groupID: null,
      scale: 1,
      privacySelectorRenderLocation: 'COMET_STREAM',
      checkPhotosToReelsUpsellEligibility: false,
      referringStoryRenderLocation: null,
      renderLocation: 'group',
      useDefaultActor: false,
      inviteShortLinkKey: null,
      isFeed: false,
      isFundraiser: false,
      isFunFactPost: false,
      isGroup: true,
      isEvent: false,
      isTimeline: false,
      isSocialLearning: false,
      isPageNewsFeed: false,
      isProfileReviews: false,
      isWorkSharedDraft: false,
    });

    const storyCreate = findByKey(documents, 'story_create');
    const story = (storyCreate && storyCreate.story) || {};
    let postID = (storyCreate && storyCreate.post_id) || story.legacy_story_hideable_id || null;
    if (!postID && story.url) {
      const match = /\/permalink\/(\d+)/.exec(story.url);
      if (match) postID = match[1];
    }

    return {
      postID: postID ? String(postID) : null,
      groupID: id,
      body: text,
      url: story.url || null,
      // Facebook returned a successful mutation payload; a post ID is only
      // present when Facebook echoed one back.
      confirmed: Boolean(postID),
    };
  }

  /**
   * Edits a post's text. Only the author of a post can edit it, and edits are
   * not available for every post type.
   *
   * @param {string} postID
   * @param {string} message
   * @param {object} [options={}]
   * @param {string} [options.authorID]  Author (or group) ID; needed for `story_id`.
   * @returns {Promise<{ postID: string, body: string, confirmed: boolean }>}
   */
  async function editPost(postID, message, options = {}) {
    const id = requireID(postID, 'postID');
    const text = requireText(message, 'message');
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('editPost requires a session with a user ID', { field: 'session' });

    await relayClient.post('editGroupPost', {
      input: {
        composer_entry_point: 'inline_composer',
        composer_source_surface: 'group',
        composer_type: 'edit',
        logging: { composer_session_id: getGUID() },
        story_id: storyID(id, options.authorID),
        with_tags_ids: [],
        inline_activities: [],
        text_format_preset_id: '0',
        group_flair: { flair_id: null },
        message: { ranges: [], text },
        attachments: [],
        composed_text: {
          block_data: ['{}'],
          block_depths: [0],
          block_types: [0],
          blocks: [text],
          entities: ['[]'],
          entity_map: '{}',
          inline_styles: ['[]'],
        },
        editable_post_feature_capabilities: ['CONTAINED_LINK', 'CONTAINED_MEDIA', 'POLL'],
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      feedLocation: 'GROUP',
      feedbackSource: 1,
      focusCommentID: null,
      scale: 1,
      privacySelectorRenderLocation: 'COMET_STREAM',
      referringStoryRenderLocation: null,
      renderLocation: 'group',
      useDefaultActor: false,
      isGroupViewerContent: false,
      shouldFetchProDashContentLibraryStory: false,
      isSocialLearning: false,
      isWorkDraftFor: false,
      ppeEnabled: false,
    });

    return { postID: id, body: text, confirmed: true };
  }

  /**
   * Deletes a post the account is allowed to delete (its own, or any post in a
   * group it moderates).
   *
   * @param {string} postID
   * @param {object} [options={}]
   * @param {string} [options.authorID]
   * @returns {Promise<{ postID: string, confirmed: boolean }>}
   */
  async function deletePost(postID, options = {}) {
    const id = requireID(postID, 'postID');
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('deletePost requires a session with a user ID', { field: 'session' });

    await relayClient.post('deleteGroupPost', {
      input: {
        story_id: storyID(id, options.authorID),
        story_location: 'PERMALINK',
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      groupID: null,
      inviteShortLinkKey: null,
      renderLocation: null,
      scale: 1,
    });

    return { postID: id, confirmed: true };
  }

  /**
   * Pins a post to the group's featured section. Requires admin rights.
   *
   * @param {string} postID
   * @param {object} [options={}]
   * @param {string} options.groupID
   * @param {string} [options.authorID]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ postID: string, pinned: boolean, permissionVerified: boolean }>}
   */
  async function pinPost(postID, options = {}) {
    const id = requireID(postID, 'postID');
    const groupID = requireID(options.groupID, 'groupID');
    const gate = await guard('pinPost', groupID, options);
    const actorID = relayClient.userID;

    await relayClient.post('pinGroupPost', {
      input: {
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
        story_id: storyID(id, options.authorID),
        group_id: groupID,
      },
      highlighted_stories: options.highlightedStories || [],
      privacySelectorRenderLocation: 'COMET_STREAM',
      scale: 3,
      referringStoryRenderLocation: null,
      renderLocation: 'group',
      useDefaultActor: true,
    }, { tolerateFieldErrors: true });

    return { postID: id, pinned: true, permissionVerified: gate.permissionVerified };
  }

  /**
   * Unpins a post. Requires admin rights.
   *
   * @param {string} postID
   * @param {object} [options={}]
   * @param {string} options.groupID
   * @param {string} [options.authorID]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ postID: string, pinned: boolean, permissionVerified: boolean }>}
   */
  async function unpinPost(postID, options = {}) {
    const id = requireID(postID, 'postID');
    const groupID = requireID(options.groupID, 'groupID');
    const gate = await guard('unpinPost', groupID, options);
    const actorID = relayClient.userID;

    await relayClient.post('unpinGroupPost', {
      input: {
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
        story_id: storyID(id, options.authorID),
        group_id: groupID,
      },
      scale: 1,
      renderLocation: 'group',
      useDefaultActor: true,
    }, { tolerateFieldErrors: true });

    return { postID: id, pinned: false, permissionVerified: gate.permissionVerified };
  }

  /**
   * Comments on a post.
   *
   * @param {string} postID
   * @param {string} message
   * @param {object} [options={}]
   * @param {string} [options.replyToCommentID]
   * @returns {Promise<{ commentID: string|null, postID: string, body: string, confirmed: boolean }>}
   */
  async function comment(postID, message, options = {}) {
    const id = requireID(postID, 'postID');
    const text = requireText(message, 'message');
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('comment requires a session with a user ID', { field: 'session' });

    const replyTo = options.replyToCommentID ? requireID(options.replyToCommentID, 'replyToCommentID') : null;

    const documents = await relayClient.post('createComment', {
      feedLocation: 'GROUP',
      feedbackSource: 0,
      groupID: null,
      input: {
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
        attachments: null,
        // Replies point at the parent comment's feedback ID; top-level comments
        // point at the post's.
        feedback_id: replyTo ? feedbackID(`${id}_${replyTo}`) : feedbackID(id),
        formatting_style: null,
        is_inline_vote_enabled_for_qna: false,
        message: { ranges: [], text },
        attribution_id_v2: attributionID('CometGroupDiscussionRoot.react'),
        vod_video_timestamp: null,
        is_tracking_encrypted: false,
        tracking: null,
        feedback_source: 'PROFILE',
        idempotence_token: `client:${getGUID()}`,
        session_id: getGUID(),
        reply_comment_parent_fbid: replyTo ? commentFeedbackID(id, replyTo) : null,
        reply_target_clicked: replyTo ? true : null,
      },
      inviteShortLinkKey: null,
      renderLocation: null,
      scale: 1,
      useDefaultActor: false,
      focusCommentID: null,
      translationType: 'AUTO_TRANSLATE',
      canUseNicknameOnComet: false,
    });

    const created = findByKey(documents, 'comment_create');
    const node = (created && (created.comment || created)) || {};
    const commentID = node.legacy_fbid || node.id || findByKey(documents, 'legacy_fbid') || null;

    return {
      commentID: commentID ? String(commentID) : null,
      postID: id,
      body: text,
      confirmed: Boolean(commentID),
    };
  }

  /**
   * Lists a post's comments.
   *
   * @param {string} postID
   * @param {object} [options={}]
   * @param {number} [options.limit=10]
   * @param {string} [options.cursor]
   * @returns {Promise<{ comments: object[], pageInfo: object|null }>}
   */
  async function comments(postID, options = {}) {
    const id = requireID(postID, 'postID');
    const limit = options.limit == null ? 10 : options.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError('limit must be an integer between 1 and 50', { field: 'limit' });
    }

    const documents = await relayClient.post('postComments', {
      commentsAfterCount: limit,
      commentsAfterCursor: options.cursor != null ? String(options.cursor) : null,
      commentsBeforeCount: null,
      commentsBeforeCursor: null,
      commentsIntentToken: null,
      feedLocation: 'GROUP',
      focusCommentID: null,
      id: feedbackID(id),
      scale: 1,
      targetDialect: null,
      useDefaultActor: false,
    });

    const nodes = collectNodes(documents, (node) => node.__typename === 'Comment' && node.legacy_fbid);
    const seen = new Set();
    const parsed = [];
    for (const node of nodes) {
      const commentID = String(node.legacy_fbid);
      if (seen.has(commentID)) continue;
      seen.add(commentID);
      const author = node.author || {};
      const body = (node.preferred_body && node.preferred_body.text)
        || (node.body && node.body.text)
        || '';
      const feedback = node.feedback || {};
      const reactors = feedback.reactors || {};
      const replies = node.replies_fields || {};
      parsed.push({
        commentID,
        postID: id,
        authorID: author.id ? String(author.id) : null,
        authorName: author.name || null,
        body,
        timestamp: node.created_time != null ? node.created_time * 1000 : null,
        reactionCount: reactors.count_reduced != null ? Number(reactors.count_reduced) : null,
        replyCount: replies.total_count != null ? replies.total_count : null,
        isReply: Boolean(node.parent_comment && node.parent_comment.id),
      });
    }
    return { comments: parsed.slice(0, limit), pageInfo: firstPageInfo(documents) };
  }

  /**
   * Deletes a comment. Requires the comment to be the account's own, or the
   * account to moderate the group.
   *
   * @param {string} postID
   * @param {string} commentID
   * @returns {Promise<{ commentID: string, postID: string, confirmed: boolean }>}
   */
  async function deleteComment(postID, commentID) {
    const post = requireID(postID, 'postID');
    const target = requireID(commentID, 'commentID');
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('deleteComment requires a session with a user ID', { field: 'session' });

    await relayClient.post('deleteComment', {
      groupID: null,
      input: {
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
        attribution_id_v2: attributionID('CometGroupDiscussionRoot.react'),
        comment_id: commentFeedbackID(post, target),
        remove_location: 'MENU',
        tracking: null,
      },
      inviteShortLinkKey: null,
      renderLocation: null,
      scale: 1,
      canUseNicknameOnComet: false,
    });

    return { commentID: target, postID: post, confirmed: true };
  }

  /**
   * Reacts to a post, or removes the current reaction with `null`.
   *
   * @param {string} postID
   * @param {'LIKE'|'LOVE'|'HAHA'|'WOW'|'SAD'|'ANGRY'|'CARE'|string|null} reaction
   * @returns {Promise<{ postID: string, reaction: string|null, confirmed: boolean }>}
   */
  async function react(postID, reaction) {
    const id = requireID(postID, 'postID');
    const reactionID = resolveReaction(reaction);
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('react requires a session with a user ID', { field: 'session' });

    await relayClient.post('setPostReaction', {
      input: {
        attribution_id_v2: attributionID('CometGroupDiscussionRoot.react'),
        feedback_id: feedbackID(id),
        feedback_reaction_id: reactionID,
        feedback_source: 'PROFILE',
        is_tracking_encrypted: false,
        tracking: null,
        session_id: getGUID(),
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      scale: 1,
      canUseNicknameOnComet: false,
      useDefaultActor: false,
    });

    return {
      postID: id,
      reaction: reactionID === '0' ? null : String(reaction).toUpperCase(),
      confirmed: true,
    };
  }

  /**
   * Publishes a text post to the logged-in account's timeline.
   *
   * Uses `ComposerStoryCreateMutation` with the timeline composer flags. The
   * group composer payload in `createPost` is the one verified against the live
   * web client; this timeline variant is derived from it and is **not**
   * live-verified here, so `confirmed` is `false` whenever Facebook returns no
   * story URL and the caller must treat the post as unconfirmed.
   *
   * @param {string} message
   * @param {object} [options]
   * @param {number} [options.baseState=1]  1 public, 2 friends, 3 only me
   * @returns {Promise<{ postID: string|null, body: string, url: string|null, confirmed: boolean }>}
   */
  async function createTimelinePost(message, options = {}) {
    const text = requireText(message, 'message');
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('createTimelinePost requires a session with a user ID', { field: 'session' });
    const baseState = options.baseState == null ? 1 : Number(options.baseState);
    if (![1, 2, 3].includes(baseState)) {
      throw new ValidationError('createTimelinePost: baseState must be 1 (public), 2 (friends) or 3 (only me)', { field: 'baseState' });
    }

    const documents = await relayClient.post('createProfilePost', {
      input: {
        composer_entry_point: 'timeline',
        composer_source_surface: 'timeline',
        composer_type: 'feed',
        logging: { composer_session_id: getGUID() },
        source: 'WWW',
        message: { ranges: [], text },
        with_tags_ids: null,
        inline_activities: [],
        text_format_preset_id: '0',
        composed_text: {
          block_data: ['{}'],
          block_depths: [0],
          block_types: [0],
          blocks: [text],
          entities: ['[]'],
          entity_map: '{}',
          inline_styles: ['[]'],
        },
        navigation_data: {
          attribution_id_v2: attributionID('CometSinglePostDialogRoot.react', 'comet.feed'),
        },
        tracking: [null],
        event_share_metadata: { surface: 'newsfeed' },
        audience: { privacy: { allow: [], base_state: String(baseState) } },
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      feedLocation: 'TIMELINE',
      feedbackSource: 0,
      focusCommentID: null,
      gridMediaWidth: null,
      groupID: null,
      scale: 1,
      privacySelectorRenderLocation: 'COMET_STREAM',
      checkPhotosToReelsUpsellEligibility: false,
      referringStoryRenderLocation: null,
      renderLocation: 'timeline',
      useDefaultActor: false,
      inviteShortLinkKey: null,
      isFeed: true,
      isFundraiser: false,
      isFunFactPost: false,
      isGroup: false,
      isEvent: false,
      isTimeline: true,
      isSocialLearning: false,
      isPageNewsFeed: false,
      isProfileReviews: false,
      isWorkSharedDraft: false,
    });

    const storyCreate = findByKey(documents, 'story_create');
    const story = (storyCreate && storyCreate.story) || {};
    let postID = (storyCreate && storyCreate.post_id) || story.legacy_story_hideable_id || null;
    if (!postID && story.url) {
      const match = /\/posts\/(\d+)/.exec(story.url) || /\/permalink\/(\d+)/.exec(story.url);
      if (match) postID = match[1];
    }

    return {
      postID: postID ? String(postID) : null,
      body: text,
      url: story.url ? String(story.url) : null,
      confirmed: Boolean(story.url),
    };
  }

  /**
   * Updates the logged-in account's profile bio.
   *
   * @param {string} bio  Up to 101 characters; an empty string clears it.
   * @returns {Promise<{ bio: string, confirmed: boolean }>}
   */
  async function setBio(bio) {
    if (typeof bio !== 'string') {
      throw new ValidationError('setBio: bio must be a string', { field: 'bio' });
    }
    const text = bio.trim();
    if (text.length > 101) {
      throw new ValidationError('setBio: a Facebook bio is limited to 101 characters', { field: 'bio' });
    }
    const actorID = relayClient.userID;
    if (!actorID) throw new ValidationError('setBio requires a session with a user ID', { field: 'session' });

    await relayClient.post('setProfileBio', {
      input: {
        bio: text,
        publish_bio_feed_story: false,
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      hasProfileTileViewID: false,
      profileTileViewID: null,
      scale: 1,
    });

    return { bio: text, confirmed: true };
  }

  /**
   * Lists the people who reacted to a post.
   *
   * @param {string} postID
   * @param {object} [options={}]
   * @param {string} [options.reaction]  Filter by reaction name or ID.
   * @returns {Promise<{ users: Array<{ userID: string, name: string, url: string|null, type: string }>, pageInfo: object|null }>}
   */
  async function reactions(postID, options = {}) {
    const id = requireID(postID, 'postID');
    const reactionID = options.reaction ? resolveReaction(options.reaction) : null;

    const documents = await relayClient.post('postReactions', {
      feedbackTargetID: feedbackID(id),
      reactionID,
      scale: 1,
    });

    const nodes = collectNodes(documents, (node) => (
      (node.__typename === 'User' || node.__typename === 'Page') && node.id && node.name
    ));
    const seen = new Set();
    const users = [];
    for (const node of nodes) {
      const userID = String(node.id);
      if (seen.has(userID)) continue;
      seen.add(userID);
      users.push({
        userID,
        name: node.name,
        url: node.url || node.profile_url || null,
        type: node.__typename,
      });
    }
    return { users, pageInfo: firstPageInfo(documents) };
  }

  /**
   * Approves a pending join request. Requires admin rights.
   *
   * @param {string} groupID
   * @param {string} userID
   * @param {object} [options={}]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ groupID: string, userID: string, approved: boolean, permissionVerified: boolean }>}
   */
  async function approveJoinRequest(groupID, userID, options = {}) {
    const group = requireID(groupID, 'groupID');
    const user = requireID(userID, 'userID');
    const gate = await guard('approveJoinRequest', group, options);
    const actorID = relayClient.userID;

    await relayClient.post('approveJoinRequest', {
      currentSection: 'MEMBER_REQUESTS',
      input: {
        attribution_id_v2: attributionID('CometGroupMemberRequestsRoot.react', 'comet.group.member_requests'),
        group_id: group,
        name_search_string: '',
        pending_member_filters: { filters: [] },
        source: 'requests_queue',
        user_id: user,
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      groupID: group,
      scale: 1,
      user_id: user,
    });

    return {
      groupID: group,
      userID: user,
      approved: true,
      permissionVerified: gate.permissionVerified,
    };
  }

  /**
   * Declines a pending join request. Requires admin rights.
   *
   * @param {string} groupID
   * @param {string} userID
   * @param {object} [options={}]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ groupID: string, userID: string, declined: boolean, permissionVerified: boolean }>}
   */
  async function declineJoinRequest(groupID, userID, options = {}) {
    const group = requireID(groupID, 'groupID');
    const user = requireID(userID, 'userID');
    const gate = await guard('declineJoinRequest', group, options);
    const actorID = relayClient.userID;

    await relayClient.post('declineJoinRequest', {
      currentSection: 'MEMBER_REQUESTS',
      input: {
        attribution_id_v2: attributionID('CometGroupMemberRequestsRoot.react', 'comet.group.member_requests'),
        consequence: 'NONE',
        group_id: group,
        name_search_string: '',
        pending_member_filters: { filters: [] },
        source: 'requests_queue',
        user_id: user,
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      scale: 1,
    });

    return {
      groupID: group,
      userID: user,
      declined: true,
      permissionVerified: gate.permissionVerified,
    };
  }

  /**
   * Removes a member. Requires admin rights.
   *
   * @param {string} groupID
   * @param {string} userID
   * @param {object} [options={}]
   * @param {boolean} [options.deletePosts=false]
   * @param {boolean} [options.deleteComments=false]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ groupID: string, userID: string, removed: boolean, permissionVerified: boolean }>}
   */
  async function removeMember(groupID, userID, options = {}) {
    const group = requireID(groupID, 'groupID');
    const user = requireID(userID, 'userID');
    const gate = await guard('removeMember', group, options);
    const actorID = relayClient.userID;

    await relayClient.post('removeGroupMember', {
      groupID: group,
      memberID: user,
      input: {
        action_source: 'MEMBER_LIST',
        attribution_id_v2: attributionID('GroupsCometMembersRoot.react', 'comet.group.members'),
        consequence: 'NONE',
        group_id: group,
        should_apply_block_to_later_created_accounts: false,
        should_apply_to_other_groups_you_manage: false,
        should_delete_comments: Boolean(options.deleteComments),
        should_delete_pending_invites: false,
        should_delete_polls: false,
        should_delete_posts: Boolean(options.deletePosts),
        should_delete_reactions: false,
        should_delete_stories: false,
        user_id: user,
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      scale: 1,
    });

    return {
      groupID: group,
      userID: user,
      removed: true,
      permissionVerified: gate.permissionVerified,
    };
  }

  /**
   * Blocks a member from the group. Requires admin rights.
   *
   * @param {string} groupID
   * @param {string} userID
   * @param {object} [options={}]
   * @param {boolean} [options.deletePosts=false]
   * @param {boolean} [options.deleteComments=false]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ groupID: string, userID: string, blocked: boolean, permissionVerified: boolean }>}
   */
  async function blockMember(groupID, userID, options = {}) {
    const group = requireID(groupID, 'groupID');
    const user = requireID(userID, 'userID');
    const gate = await guard('blockMember', group, options);
    const actorID = relayClient.userID;

    await relayClient.post('blockGroupMember', {
      groupID: group,
      memberID: user,
      input: {
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
        action_source: 'MEMBER_LIST',
        apply_to_later_created_accounts: false,
        apply_to_other_groups_you_manage: false,
        attribution_id_v2: attributionID('GroupsCometMembersRoot.react', 'comet.group.members'),
        delete_recent_comments: Boolean(options.deleteComments),
        delete_recent_invites: false,
        delete_recent_poll_options: false,
        delete_recent_posts: Boolean(options.deletePosts),
        delete_recent_reactions: false,
        delete_recent_story_threads: false,
        group_id: group,
        user_id: user,
      },
      inviteShortLinkKey: null,
      scale: 1,
    });

    return {
      groupID: group,
      userID: user,
      blocked: true,
      permissionVerified: gate.permissionVerified,
    };
  }

  /**
   * Invites users to the group. Requires admin rights.
   *
   * @param {string} groupID
   * @param {string|string[]} userIDs
   * @param {object} [options={}]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ groupID: string, invited: string[], permissionVerified: boolean }>}
   */
  async function invite(groupID, userIDs, options = {}) {
    const group = requireID(groupID, 'groupID');
    const list = (Array.isArray(userIDs) ? userIDs : [userIDs]).map((value) => requireID(value, 'userIDs'));
    if (list.length === 0) throw new ValidationError('userIDs must not be empty', { field: 'userIDs' });
    if (list.length > 100) throw new ValidationError('at most 100 users can be invited per call', { field: 'userIDs' });

    const gate = await guard('invite', group, options);
    const actorID = relayClient.userID;

    await relayClient.post('inviteToGroup', {
      input: {
        attribution_id_v2: attributionID('CometGroupDiscussionRoot.react', 'comet.group'),
        email_addresses: [],
        group_id: group,
        source: 'comet_invite_friends',
        user_ids: list,
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      groupID: group,
    });

    return { groupID: group, invited: list, permissionVerified: gate.permissionVerified };
  }

  /**
   * Updates the group name and/or description. Requires admin rights.
   *
   * Passing both as `null` would be a no-op on Facebook's side, so at least one
   * field is required.
   *
   * @param {string} groupID
   * @param {{ name?: string, description?: string }} settings
   * @param {object} [options={}]
   * @param {boolean} [options.verifyPermissions=true]
   * @returns {Promise<{ groupID: string, name: string|null, description: string|null, permissionVerified: boolean }>}
   */
  async function updateInfo(groupID, settings = {}, options = {}) {
    const group = requireID(groupID, 'groupID');
    if (settings.name == null && settings.description == null) {
      throw new ValidationError('updateInfo requires a name or a description', { field: 'settings' });
    }
    if (settings.name != null && (typeof settings.name !== 'string' || settings.name.trim() === '')) {
      throw new ValidationError('name must be a non-empty string', { field: 'name' });
    }
    if (settings.description != null && typeof settings.description !== 'string') {
      throw new ValidationError('description must be a string', { field: 'description' });
    }

    const gate = await guard('updateInfo', group, options);
    const actorID = relayClient.userID;

    await relayClient.post('updateGroupInfo', {
      input: {
        description: settings.description != null ? String(settings.description) : null,
        group_id: group,
        name: settings.name != null ? String(settings.name) : null,
        actor_id: actorID,
        client_mutation_id: relayClient.nextMutationID(),
      },
      scale: 1,
    });

    return {
      groupID: group,
      name: settings.name != null ? settings.name : null,
      description: settings.description != null ? settings.description : null,
      permissionVerified: gate.permissionVerified,
    };
  }

  /**
   * Throws a `NotSupportedError` for an operation Facebook's web surface does
   * not expose. Use this (or `UNSUPPORTED`) rather than guessing.
   *
   * @param {keyof typeof UNSUPPORTED} operation
   * @returns {never}
   */
  function unsupported(operation) {
    const entry = UNSUPPORTED[operation];
    if (!entry) {
      throw new ValidationError(`Unknown operation "${operation}"`, { field: 'operation' });
    }
    throw new NotSupportedError(operation, entry);
  }

  return {
    info,
    permissions,
    rules,
    members,
    posts,
    createPost,
    editPost,
    deletePost,
    pinPost,
    unpinPost,
    comment,
    comments,
    deleteComment,
    react,
    reactions,
    createTimelinePost,
    setBio,
    approveJoinRequest,
    declineJoinRequest,
    removeMember,
    blockMember,
    invite,
    updateInfo,
    unsupported,
    UNSUPPORTED,
    REACTIONS,
    relay: relayClient,
  };
}

module.exports = {
  createGroupsAPI,
  REACTIONS,
  UNSUPPORTED,
  resolveReaction,
  parseCount,
  storyID,
  firstPageInfo,
};
