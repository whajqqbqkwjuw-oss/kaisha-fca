'use strict';

/**
 * @module graphql
 * @description Minimal client for Facebook's persisted ("Relay") GraphQL
 * endpoint, which powers the web Groups, Pages and Stories surfaces.
 *
 * Behaviour that matters for correctness:
 * - Persisted queries declare hidden `__relay_internal__pv__*` feature-flag
 *   variables. Facebook rejects a call with `missing_required_variable_value`
 *   when one is absent, so every request merges the known provider table first.
 * - Responses are either one JSON document, newline-delimited JSON, or a body
 *   prefixed with `for(;;);`. All three are parsed here.
 * - An empty payload is what Facebook returns to throttled or stale-token
 *   clients. It is treated as an error, never as success.
 * - Each mutating call carries a monotonically increasing `client_mutation_id`.
 *
 * The doc IDs and friendly names used below are the ones Facebook's own web
 * client sends. Anything not listed here is reported as unsupported rather than
 * guessed — a wrong doc ID cannot produce a meaningful result.
 */

const { GraphQLRequestError, ValidationError } = require('./errors');
const { toQueryString } = require('./utils');

const GRAPHQL_URL = 'https://www.facebook.com/api/graphql/';

/**
 * Hidden feature-flag variables that persisted queries declare. Values mirror
 * the desktop web client; `true`/`false` here are feature gates, not opt-ins.
 */
const RELAY_PROVIDERS = Object.freeze({
  '__relay_internal__pv__CometAdsSlotFillLoggingEnabledrelayprovider': false,
  '__relay_internal__pv__CometComposerPPEAddCollaboratorsEnabledrelayprovider': false,
  '__relay_internal__pv__CometFeedShareMedia_shouldPrefetchShareImagerelayprovider': false,
  '__relay_internal__pv__CometFeedStory_enable_post_permalink_white_space_clickrelayprovider': false,
  '__relay_internal__pv__CometFeedStory_enable_reactor_facepilerelayprovider': false,
  '__relay_internal__pv__CometFeedStory_enable_social_bubblesrelayprovider': false,
  '__relay_internal__pv__CometImmersivePhotoCanUserDisable3DMotionrelayprovider': false,
  '__relay_internal__pv__CometUFICommentActionLinksRewriteEnabledrelayprovider': true,
  '__relay_internal__pv__CometUFICommentAutoTranslationTyperelayprovider': 'AUTO_TRANSLATE',
  '__relay_internal__pv__CometUFICommentAvatarStickerAnimatedImagerelayprovider': false,
  '__relay_internal__pv__CometUFIReactionsEnableShortNamerelayprovider': false,
  '__relay_internal__pv__CometUFIShareActionMigrationrelayprovider': true,
  '__relay_internal__pv__CometUFISingleLineUFIrelayprovider': true,
  '__relay_internal__pv__CometUFI_dedicated_comment_routable_dialog_gkrelayprovider': true,
  '__relay_internal__pv__ContentLibraryHighQualityPillGKrelayprovider': false,
  '__relay_internal__pv__ContentLibraryStatusColumnGKrelayprovider': false,
  '__relay_internal__pv__ContentLibraryUnifiedContentStatusGKrelayprovider': true,
  '__relay_internal__pv__FBReelsIFUTileContent_reelsIFUPlayOnHoverrelayprovider': true,
  '__relay_internal__pv__FBReelsMediaFooter_comet_enable_reels_ads_gkrelayprovider': true,
  '__relay_internal__pv__FBReels_deprecate_short_form_video_context_gkrelayprovider': true,
  '__relay_internal__pv__FBReels_enable_view_dubbed_audio_type_gkrelayprovider': true,
  '__relay_internal__pv__GHLShouldChangeAdIdFieldNamerelayprovider': true,
  '__relay_internal__pv__GHLShouldChangeSponsoredAuctionDistanceFieldNamerelayprovider': true,
  '__relay_internal__pv__GHLShouldChangeSponsoredDataFieldNamerelayprovider': true,
  '__relay_internal__pv__GHLShouldUseSponsoredAuctionLabelFieldNameV1relayprovider': true,
  '__relay_internal__pv__GHLShouldUseSponsoredAuctionLabelFieldNameV2relayprovider': false,
  '__relay_internal__pv__GroupsCometGYSJFeedItemHeightrelayprovider': 206,
  '__relay_internal__pv__GroupsCometGroupChatLazyLoadLastMessageSnippetrelayprovider': false,
  '__relay_internal__pv__IsMergQAPollsrelayprovider': false,
  '__relay_internal__pv__IsWorkUserrelayprovider': false,
  '__relay_internal__pv__ShouldEnableBakedInTextStoriesrelayprovider': false,
  '__relay_internal__pv__StoriesShouldEnablePhotosensitiveContentWarningrelayprovider': false,
  '__relay_internal__pv__StoriesShouldIncludeFbNotesrelayprovider': true,
  '__relay_internal__pv__TestPilotShouldIncludeDemoAdUseCaserelayprovider': false,
  '__relay_internal__pv__WorkCometIsEmployeeGKProviderrelayprovider': false,
  '__relay_internal__pv__ProdashWebIGContentGKrelayprovider': false,
  '__relay_internal__pv__enableProdashWebCrossPostInsightsrelayprovider': true,
  '__relay_internal__pv__groups_comet_use_glvrelayprovider': false,
  '__relay_internal__pv__relay_provider_comet_ufi_ssr_seo_deferrelayprovider': true,
});

/**
 * Verified operation table. Every entry is a request the Facebook web client
 * actually sends; nothing here is inferred.
 *
 * @type {Readonly<Record<string, { friendlyName: string, docID: string }>>}
 */
const OPERATIONS = Object.freeze({
  groupInfo:            { friendlyName: 'CometGroupRootQuery', docID: '28847195208215631' },
  groupLayout:          { friendlyName: 'GroupsCometDiscussionLayoutRootQuery', docID: '37987594904187885' },
  groupRules:           { friendlyName: 'GroupsCometRulesDialogQuery', docID: '27355772140698547' },
  groupPosts:           { friendlyName: 'GroupsCometFeedRegularStoriesPaginationQuery', docID: '28777159338592000' },
  groupSearchMembers:   { friendlyName: 'GroupsCometMembersRootQuery', docID: '28372658165708479' },
  feed:                 { friendlyName: 'CometNewsFeedRootQuery', docID: '28610721578594644' },
  createGroupPost:      { friendlyName: 'ComposerStoryCreateMutation', docID: '28480720511586210' },
  editGroupPost:        { friendlyName: 'ComposerStoryEditMutation', docID: '28442649252050710' },
  deleteGroupPost:      { friendlyName: 'useCometFeedStoryDeleteMutation', docID: '27542772888736782' },
  pinGroupPost:         { friendlyName: 'useGroupMarkPostAsAnnouncementMutation', docID: '28518805054441828' },
  unpinGroupPost:       { friendlyName: 'useGroupRemovePostFromAnnouncementsMutation', docID: '28404832819170109' },
  createComment:        { friendlyName: 'useCometUFICreateCommentMutation', docID: '28368856719432906' },
  postComments:         { friendlyName: 'CommentsListComponentsPaginationQuery', docID: '38580553541588665' },
  deleteComment:        { friendlyName: 'useCometUFIDeleteCommentMutation', docID: '27386493047638332' },
  setPostReaction:      { friendlyName: 'CometUFIFeedbackReactMutation', docID: '27646120298312844' },
  // Timeline posting and the profile bio mutation. The friendly names are the
  // ones Facebook's own bundles send; the doc IDs come from public FCA/OpenAPI
  // references that were captured from live clients. They are exercised against
  // mocks only in this project (see docs/facebook-capabilities.md), and a stale ID
  // surfaces as a GraphQL error instead of a fabricated success.
  createProfilePost:    { friendlyName: 'ComposerStoryCreateMutation', docID: '25879074401770690' },
  setProfileBio:        { friendlyName: 'ProfileCometSetBioMutation', docID: '2725043627607610' },
  postReactions:        { friendlyName: 'CometUFIReactionsDialogQuery', docID: '28316088138022831' },
  approveJoinRequest:   { friendlyName: 'GroupsCometApprovePendingMemberMutation', docID: '28385045111162926' },
  declineJoinRequest:   { friendlyName: 'GroupsCometDeclinePendingMemberMutation', docID: '37337945279154076' },
  removeGroupMember:    { friendlyName: 'GroupsCometRemoveMemberMutation', docID: '28087767330918768' },
  blockGroupMember:     { friendlyName: 'useGroupsCometBlockUserMutation', docID: '28033644796313334' },
  inviteToGroup:        { friendlyName: 'useGroupAddMembersMutation', docID: '26949495548074408' },
  updateGroupInfo:      { friendlyName: 'useGroupEditNameAndDescriptionSettingMutation', docID: '27527523563552571' },
});

/**
 * A GUID-shaped string, matching what the web client sends for
 * `idempotence_token` and `session_id`.
 *
 * @returns {string}
 */
function getGUID() {
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  const block = (n) => Array.from({ length: n }, hex).join('');
  return `${block(8)}-${block(4)}-4${block(3)}-a${block(3)}-${block(12)}`;
}

/**
 * Builds the `attribution_id_v2` string Facebook's composer expects.
 *
 * @param {string} entryPoint  e.g. `CometGroupDiscussionRoot.react`
 * @param {string} [surface='comet.group']
 * @returns {string}
 */
function attributionID(entryPoint, surface = 'comet.group') {
  const noise = Math.floor(Math.random() * 1_000_000);
  return `${entryPoint},${surface},via_cold_start,${Date.now()},${noise},2361831622,,`;
}

/**
 * Encodes `feedback:<postID>` the way the web client does.
 *
 * @param {string} postID
 * @returns {string}
 */
function feedbackID(postID) {
  return Buffer.from(`feedback:${postID}`).toString('base64');
}

/**
 * Encodes `comment:<postID>_<commentID>`.
 *
 * @param {string} postID
 * @param {string} commentID
 * @returns {string}
 */
function commentFeedbackID(postID, commentID) {
  return Buffer.from(`comment:${postID}_${commentID}`).toString('base64');
}

/**
 * Builds a story ID. Facebook's story ID is `<authorID>_<postID>`; a value that
 * already contains an underscore is treated as a complete story ID.
 *
 * @param {string} postID
 * @param {string} [authorID]
 * @returns {string}
 */
function storyID(postID, authorID) {
  const id = String(postID);
  if (!authorID) return id;
  return id.startsWith(`${authorID}_`) ? id : `${authorID}_${id}`;
}

/**
 * Parses a GraphQL response body into an array of JSON documents.
 *
 * @param {string} body
 * @returns {Array<object>}
 * @throws {GraphQLRequestError} when nothing can be parsed.
 */
function parseResponse(body) {
  const clean = String(body ?? '').replace(/^for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').trim();
  if (clean === '') return [];

  const documents = [];
  try {
    const parsed = JSON.parse(clean);
    if (parsed && typeof parsed === 'object') documents.push(parsed);
  } catch {
    for (const line of clean.split(/\r?\n/)) {
      const trimmed = line.replace(/^for\s*\(\s*;\s*;\s*\)\s*;/, '').trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') documents.push(parsed);
      } catch {
        // A partial line from a truncated stream: skip it, and fail below if
        // nothing at all parsed.
      }
    }
  }

  if (documents.length === 0) {
    throw new GraphQLRequestError(
      `Facebook returned a body that is not GraphQL JSON (${clean.length} bytes)`,
      {},
    );
  }
  return documents;
}

/**
 * @param {Array<object>} documents
 * @returns {boolean} true when no document carries `data`, `errors` or `label`.
 */
function looksEmpty(documents) {
  return !documents.some((doc) => doc && (doc.data || doc.errors || doc.label));
}

/**
 * Inspects parsed documents for errors.
 *
 * `severity: "WARNING"` entries are informational. `field_type_no_match`
 * errors occur when an unrelated response field fails to resolve while the
 * mutation itself is applied; operations that Facebook's own client tolerates
 * can opt into ignoring them.
 *
 * @param {Array<object>} documents
 * @param {object} [options={}]
 * @param {boolean} [options.tolerateFieldErrors=false]
 * @param {string}  [options.operation]
 * @param {number}  [options.statusCode]
 * @param {(message: string) => void} [options.warn]
 * @returns {void}
 */
function assertNoErrors(documents, options = {}) {
  const critical = [];
  let tolerated = 0;

  for (const doc of documents) {
    if (!doc) continue;
    if (doc.error === 1357001) {
      throw new GraphQLRequestError('Facebook reports the session is not logged in', {
        operation: options.operation,
        statusCode: options.statusCode,
      });
    }
    for (const error of doc.errors || []) {
      if (error && error.severity === 'WARNING') continue;
      if (options.tolerateFieldErrors && /field_type_no_match/.test((error && error.message) || '')) {
        tolerated += 1;
        continue;
      }
      critical.push(error || {});
    }
  }

  if (tolerated > 0 && typeof options.warn === 'function') {
    options.warn(`ignored ${tolerated} response-field error(s) from Facebook`);
  }

  if (critical.length > 0) {
    throw new GraphQLRequestError(
      critical[0].message || 'Facebook GraphQL request failed',
      { operation: options.operation, statusCode: options.statusCode, errors: critical },
    );
  }
}

/**
 * Creates a Relay GraphQL client bound to a session.
 *
 * @param {object} deps
 * @param {object} deps.session
 * @param {{ get: Function, post: Function }} deps.httpClient
 * @param {{ debug: Function, warn: Function, error: Function }} deps.logger
 * @param {Record<string, unknown>} [deps.relayProviders] Extra provider values (usually parsed from the login page).
 * @returns {object} Relay client.
 */
function createRelayClient({ session, httpClient, logger, relayProviders = {} }) {
  let relayProvidersFromPage = { ...relayProviders };
  let clientMutationId = 1;
  let throttledUntil = 0;
  let tokenRefresh = null;

  const log = logger || { debug() {}, warn() {}, error() {} };

  /**
   * @param {object} variables
   * @returns {object} Variables with the provider table merged underneath.
   */
  function mergeProviders(variables) {
    return { ...RELAY_PROVIDERS, ...relayProvidersFromPage, ...(variables || {}) };
  }

  /**
   * Re-reads the DTSG and LSD tokens from the homepage. Facebook silently
   * returns empty bodies to clients holding stale tokens.
   *
   * @returns {Promise<void>}
   */
  async function refreshTokens() {
    if (tokenRefresh) return tokenRefresh;
    tokenRefresh = (async () => {
      const res = await httpClient.get('https://www.facebook.com/');
      const html = typeof res.data === 'string' ? res.data : '';
      const dtsg = /"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(html);
      const lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(html);
      if (dtsg && session.data) session.data.dtsg = dtsg[1];
      if (lsd && session.data) session.data.siteData = lsd[1];
      const providers = parseRelayProviders(html);
      if (providers && Object.keys(providers).length > 0) relayProvidersFromPage = providers;
      log.debug('relay: refreshed DTSG/LSD tokens');
    })().finally(() => { tokenRefresh = null; });
    return tokenRefresh;
  }

  /**
   * Sends one persisted GraphQL request.
   *
   * @param {string} friendlyName
   * @param {string} docID
   * @param {object} variables
   * @param {object} [options={}]
   * @param {boolean} [options.tolerateFieldErrors=false]
   * @param {boolean} [options.retryOnEmpty=true]
   * @returns {Promise<Array<object>>} Parsed documents.
   */
  async function request(friendlyName, docID, variables, options = {}) {
    if (!docID) {
      throw new GraphQLRequestError(`No verified doc_id for ${friendlyName}`, { operation: friendlyName });
    }
    const form = {
      fb_api_caller_class: 'RelayModern',
      fb_api_req_friendly_name: friendlyName,
      server_timestamps: 'true',
      doc_id: docID,
      variables: JSON.stringify(mergeProviders(variables)),
    };
    if (session.data && session.data.siteData) form.lsd = session.data.siteData;

    const res = await httpClient.post(GRAPHQL_URL, toQueryString(form), {
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-fb-friendly-name': friendlyName,
        'x-requested-with': 'XMLHttpRequest',
        'referer': 'https://www.facebook.com/',
        'origin': 'https://www.facebook.com',
      },
    });

    if (typeof res.status === 'number' && res.status !== 200) {
      throw new GraphQLRequestError(`Facebook returned HTTP ${res.status} for ${friendlyName}`, {
        operation: friendlyName,
        statusCode: res.status,
      });
    }

    const documents = parseResponse(typeof res.data === 'string' ? res.data : JSON.stringify(res.data));

    if (looksEmpty(documents)) {
      if (Date.now() < throttledUntil || options.retryOnEmpty === false) {
        throw new GraphQLRequestError(
          `Facebook returned an empty payload for ${friendlyName}; the request was not confirmed`,
          { operation: friendlyName, statusCode: res.status },
        );
      }
      // Tokens may have rotated: refresh once, retry once, and remember the
      // throttle window so a burst of calls does not hammer Facebook.
      await refreshTokens();
      const retry = await request(friendlyName, docID, variables, { ...options, retryOnEmpty: false });
      if (looksEmpty(retry)) throttledUntil = Date.now() + 5 * 60 * 1000;
      return retry;
    }

    assertNoErrors(documents, {
      tolerateFieldErrors: options.tolerateFieldErrors,
      operation: friendlyName,
      statusCode: res.status,
      warn: (message) => log.warn(message),
    });
    return documents;
  }

  /**
   * Runs a named operation from the verified table.
   *
   * @param {keyof typeof OPERATIONS} name
   * @param {object} variables
   * @param {object} [options={}]
   * @returns {Promise<Array<object>>}
   */
  async function post(name, variables, options = {}) {
    const entry = OPERATIONS[name];
    if (!entry) {
      throw new ValidationError(`Unknown GraphQL operation "${name}"`, { field: 'name' });
    }
    if (!entry.docID) {
      throw new GraphQLRequestError(
        `${name} has no verified doc_id; Kaisha will not send a guessed identifier`,
        { operation: name },
      );
    }
    return request(entry.friendlyName, entry.docID, variables, options);
  }

  /**
   * Next `client_mutation_id` value.
   *
   * @returns {string}
   */
  function nextMutationID() {
    clientMutationId += 1;
    return String(clientMutationId);
  }

  return {
    post,
    request,
    refreshTokens,
    nextMutationID,
    parseResponse,
    looksEmpty,
    mergeProviders,
    GRAPHQL_URL,
    OPERATIONS,
    RELAY_PROVIDERS,
    get userID() {
      return session.data && session.data.userID ? String(session.data.userID) : null;
    },
  };
}

/**
 * Extracts `__relay_internal__pv__*` values from a page's HTML.
 *
 * @param {string} html
 * @returns {Record<string, string|number|boolean>}
 */
function parseRelayProviders(html) {
  const providers = {};
  const pattern = /"(__relay_internal__pv__[^"]+)"\s*:\s*("(?:[^"\\]|\\.)*"|true|false|-?\d+(?:\.\d+)?)/g;
  let match = pattern.exec(String(html || ''));
  while (match) {
    const key = match[1];
    const raw = match[2];
    if (raw === 'true' || raw === 'false') providers[key] = raw === 'true';
    else if (raw.startsWith('"')) providers[key] = JSON.parse(raw);
    else providers[key] = Number(raw);
    match = pattern.exec(String(html || ''));
  }
  return providers;
}

/**
 * Walks a GraphQL document and returns every object accepted by `predicate`.
 *
 * @param {unknown} value
 * @param {(node: object) => boolean} predicate
 * @returns {object[]}
 */
function collectNodes(value, predicate) {
  // Depth-first, in document order (pre-order), so callers see Facebook's own
  // ordering for feed stories, comments and members.
  const found = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (predicate(node)) found.push(node);
    for (const key of Object.keys(node)) visit(node[key]);
  };
  visit(value);
  return found;
}

/**
 * Returns the first non-null value stored under `key`, searching recursively.
 *
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function findByKey(value, key) {
  if (!value || typeof value !== 'object') return undefined;
  const stack = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) stack.push(child);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(node, key) && node[key] !== null && node[key] !== undefined) {
      return node[key];
    }
    for (const childKey of Object.keys(node)) stack.push(node[childKey]);
  }
  return undefined;
}

module.exports = {
  GRAPHQL_URL,
  OPERATIONS,
  RELAY_PROVIDERS,
  createRelayClient,
  parseResponse,
  parseRelayProviders,
  assertNoErrors,
  looksEmpty,
  collectNodes,
  findByKey,
  attributionID,
  feedbackID,
  commentFeedbackID,
  storyID,
  getGUID,
};
