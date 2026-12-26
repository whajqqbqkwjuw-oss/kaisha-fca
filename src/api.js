'use strict';

/**
 * @module api
 * @description High-level Messenger API: messaging, group management,
 * attachments, message history, search, forward, quote-reply, voice messages,
 * documents, attachment downloads, shared media, nicknames, admin controls,
 * group leaving, reaction removal, conversation management, plus the universal
 * media pipeline (sendMedia / uploadMedia) and sticker messages.
 */

const { toQueryString, sleep } = require('./utils');
const { uploadAttachments } = require('./upload');
const { downloadFile, downloadFiles } = require('./download');
const { createMediaPipeline } = require('./media');
const { createLightSpeedSender } = require('./lightspeed');
const { createGroupsAPI } = require('./groups');
const { createPagesAPI } = require('./pages');
const { createStoriesAPI } = require('./stories');
const {
  UploadError,
  MediaValidationError,
  DeliveryError,
  ThreadInfoError,
  ValidationError,
  NotSupportedError,
} = require('./errors');

const GRAPH_API_BASE  = 'https://www.facebook.com/api/graphql/';
const MESSENGER_SEND  = 'https://www.facebook.com/messaging/send/';
const UNSEND_URL      = 'https://www.facebook.com/messaging/unsend/';
const MARK_READ_URL   = 'https://www.facebook.com/ajax/mercury/change_read_status.php';
const TYPING_URL      = 'https://www.facebook.com/ajax/messaging/typ.php';
const FRIEND_LIST_URL = 'https://www.facebook.com/chat/user_info_all/';
const SEARCH_URL      = 'https://www.facebook.com/ajax/typeahead/search.php';
const MSG_SEARCH_URL  = 'https://www.facebook.com/ajax/mercury/search_messages.php';
const MSG_HISTORY_URL = 'https://www.facebook.com/ajax/mercury/thread_info.php';
const THREAD_INFO_URL = 'https://www.facebook.com/ajax/mercury/thread_info.php';
const SHARED_MEDIA_URL       = 'https://www.facebook.com/ajax/mercury/attachments_for_thread.php';
const GROUP_CREATE_URL        = 'https://www.facebook.com/messaging/new_thread/';
const GROUP_ADD_MEMBER_URL    = 'https://www.facebook.com/messaging/add_members/';
const GROUP_REMOVE_MEMBER_URL = 'https://www.facebook.com/messaging/remove_members/';
const GROUP_NAME_URL          = 'https://www.facebook.com/messaging/set_thread_name/';
const GROUP_EMOJI_URL         = 'https://www.facebook.com/messaging/set_thread_emoji/';
const GROUP_IMAGE_URL         = 'https://www.facebook.com/messaging/set_thread_image/';
const GROUP_NICKNAME_URL      = 'https://www.facebook.com/messaging/set_nickname/';
const GROUP_ADMIN_URL         = 'https://www.facebook.com/messaging/set_admin/';
const GROUP_LEAVE_URL         = 'https://www.facebook.com/messaging/remove_members/';
const ARCHIVE_URL             = 'https://www.facebook.com/ajax/mercury/change_archived_status.php';
const MUTE_URL                = 'https://www.facebook.com/ajax/mercury/change_mute_settings.php';
const THREAD_SEARCH_URL       = 'https://www.facebook.com/ajax/mercury/search_threads.php';


/**
 * Builds the shared form-post body that every Messenger API call requires.
 *
 * @param {import('./session').Session} session
 * @param {Record<string,string|number>} extra
 * @returns {string} URL-encoded body string.
 */
function buildFormBody(session, extra = {}) {
  const base = {
    fb_dtsg:    session.data.dtsg,
    fb_dtsg_ag: session.data.fbDtsgAg,
    jazoest:    computeJazoest(session.data.dtsg),
    __user:     session.data.userID,
    __a:        '1',
    __dyn:      '',
    __csr:      '',
    __req:      'a',
    __hs:       '',
    dpr:        '1',
    __ccg:      'GOOD',
    lsd:        session.data.siteData,
    ...extra,
  };
  return toQueryString(base);
}

/**
 * Computes the `jazoest` value Facebook requires alongside the DTSG token.
 *
 * @param {string} dtsg
 * @returns {string}
 */
function computeJazoest(dtsg) {
  let sum = 0;
  for (let i = 0; i < dtsg.length; i++) {
    sum += dtsg.charCodeAt(i);
  }
  return `2${sum}`;
}

/**
 * Generates a Facebook-compatible offline threading ID.
 *
 * @returns {string}
 */
function generateOfflineThreadingID() {
  const now  = BigInt(Date.now());
  const rand = BigInt(Math.floor(Math.random() * 4294967295));
  return String((now << 22n) | (rand & 0x3FFFFFn));
}

/**
 * Strips Facebook's for(;;); JSON hijacking prefix and parses the result.
 *
 * @param {string|object} raw
 * @returns {object}
 */
function parseFBResponse(raw) {
  const text    = typeof raw === 'string' ? raw : JSON.stringify(raw);
  const cleaned = text.replace(/^for\s*\(;;\);/, '');
  return JSON.parse(cleaned);
}

/**
 * Normalises an attachment object from a raw Messenger API response into a
 * consistent shape used across fetchMessageHistory, fetchSharedMedia, etc.
 *
 * @param {object} raw
 * @returns {NormalisedAttachment}
 *
 * @typedef {object} NormalisedAttachment
 * @property {string} id
 * @property {string} type      - 'image'|'video'|'audio'|'file'|'sticker'|'unknown'
 * @property {string} url
 * @property {string} filename
 * @property {number} filesize
 * @property {number} width
 * @property {number} height
 * @property {number} duration  - milliseconds
 * @property {string} mimeType
 */
function normaliseAttachment(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      id: '', type: 'unknown', url: '', filename: '',
      filesize: 0, width: 0, height: 0, duration: 0, mimeType: '',
    };
  }

  const type =
    raw.attach_type === 1           ? 'image'   :
    raw.attach_type === 2           ? 'sticker' :
    raw.attach_type === 3           ? 'file'    :
    raw.attach_type === 4           ? 'video'   :
    raw.attach_type === 5           ? 'audio'   :
    raw.__typename === 'MessageImage'         ? 'image'   :
    raw.__typename === 'MessageVideo'         ? 'video'   :
    raw.__typename === 'MessageAudio'         ? 'audio'   :
    raw.__typename === 'MessageFile'          ? 'file'    :
    raw.__typename === 'MessageAnimatedImage' ? 'image'   :
    raw.__typename === 'MessageSticker'       ? 'sticker' :
    'unknown';

  const url =
    raw.url              ??
    raw.large_preview?.uri ??
    raw.preview?.uri     ??
    raw.playable_url     ??
    raw.audio_url        ??
    raw.url_shimhash     ??
    '';

  return {
    id:       String(raw.id ?? raw.fbid ?? raw.metadata?.fbid ?? ''),
    type,
    url,
    filename: raw.filename ?? raw.name ?? raw.title ?? '',
    filesize: Number(raw.filesize ?? raw.file_size ?? 0),
    width:    Number(raw.original_dimensions?.width  ?? raw.width  ?? 0),
    height:   Number(raw.original_dimensions?.height ?? raw.height ?? 0),
    duration: Number(raw.playable_duration_in_ms ?? raw.duration ?? 0),
    mimeType: raw.mimeType ?? raw.mime_type ?? '',
  };
}

/**
 * Converts a raw thread node from a GraphQL or AJAX response into the
 * standard ThreadListItem shape shared by fetchThreadList, fetchGroupList,
 * fetchUnreadConversations, fetchRecentConversations, and searchThreads.
 *
 * @param {object} node
 * @returns {ThreadListItem}
 *
 * @typedef {object} ThreadListItem
 * @property {string}   threadID
 * @property {string}   name
 * @property {boolean}  isGroup
 * @property {string}   lastMessage
 * @property {number}   lastTimestamp
 * @property {string[]} participantIDs
 * @property {number}   unreadCount
 * @property {string}   imageSrc
 * @property {boolean}  isArchived
 * @property {boolean}  isMuted
 */
function normaliseThreadNode(node) {
  const participants   = node.all_participants?.nodes ?? [];
  const participantIDs = participants
    .map((p) => p.messaging_actor?.id ?? '')
    .filter(Boolean);

  const lastMsg = node.last_message?.nodes?.[0];

  return {
    threadID:      node.thread_key?.thread_fbid ?? node.thread_key?.other_user_id ?? '',
    name:          node.name ?? node.thread_name ?? '',
    isGroup:       node.thread_type === 'GROUP',
    lastMessage:   lastMsg?.snippet ?? lastMsg?.message?.text ?? '',
    lastTimestamp: Number(lastMsg?.timestamp_precise ?? 0),
    participantIDs,
    unreadCount:   node.unread_count ?? 0,
    imageSrc:      node.image?.uri ?? '',
    isArchived:    Boolean(node.is_archived ?? false),
    isMuted:       Boolean(node.mute_until ?? node.is_muted ?? false),
  };
}

/**
 * Creates the Messenger API client.
 *
 * @param {import('./session').Session}   session
 * @param {import('./http').HttpClient}   httpClient
 * @param {import('./logger').Logger}     logger
 * @returns {MessengerAPI}
 */
function createAPI(session, httpClient, logger, transportOptions = {}) {
  const JSON_HEADERS = {
    'content-type':       'application/x-www-form-urlencoded',
    'x-fb-friendly-name': 'MessengerRequest',
    'x-requested-with':   'XMLHttpRequest',
    'referer':            'https://www.facebook.com/',
    'origin':             'https://www.facebook.com',
  };

  /**
   * Low-level GraphQL call.
   *
   * @param {string} docID
   * @param {object} variables
   * @returns {Promise<object>}
   */
  async function graphql(docID, variables) {
    const body = buildFormBody(session, {
      doc_id:    docID,
      variables: JSON.stringify(variables),
    });

    const res = await httpClient.post(GRAPH_API_BASE, body, {
      headers: JSON_HEADERS,
    });

    const raw       = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const firstLine = raw.split('\n').find((l) => l.trim().startsWith('{'));
    if (!firstLine) throw new Error('GraphQL response contained no JSON object');

    const parsed = JSON.parse(firstLine);
    if (parsed.errors?.length) {
      throw new Error(`GraphQL error: ${parsed.errors[0].message}`);
    }
    return parsed.data ?? parsed;
  }

  /**
   * Fetches the Messenger Sync Queue cursor required before MQTT can deliver
   * normal incoming-message deltas.
   *
   * @returns {Promise<string>}
   */
  async function fetchSyncSequenceId() {
    const queries = JSON.stringify({
      o0: {
        doc_id: '1349387578499440',
        query_params: {
          limit: 1,
          before: null,
          tags: ['INBOX'],
          includeDeliveryReceipts: false,
          includeSeqID: true,
        },
      },
    });
    const body = buildFormBody(session, {
      av: session.data.pageID,
      queries,
    });
    const res = await httpClient.post(
      'https://www.facebook.com/api/graphqlbatch/',
      body,
      { headers: JSON_HEADERS }
    );

    if (res.status >= 400) {
      throw new Error(`Messenger sync sequence request failed (HTTP ${res.status})`);
    }

    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const cleaned = raw.replace(/^for\s*\(;;\);/, '').trim();
    const records = cleaned.split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => {
      try {
        return JSON.parse(line);
      } catch (err) {
        throw new Error(`Messenger sync sequence response was not valid JSON: ${err.message}`);
      }
    });
    const batch = records.length === 1 && Array.isArray(records[0]) ? records[0] : records;
    if (batch.length === 0) {
      throw new Error('Facebook returned an empty response instead of a Messenger sync sequence ID');
    }

    const summary = batch.find((item) => item && typeof item === 'object' &&
      (item.successful_results !== undefined || item.error_results !== undefined));
    if (summary && Number(summary.error_results || 0) > 0) {
      throw new Error('Facebook rejected the Messenger sync sequence GraphQL request');
    }

    const sequenceID = batch.find((item) => item?.o0?.data?.viewer?.message_threads)
      ?.o0.data.viewer.message_threads.sync_sequence_id;
    if (sequenceID === undefined || sequenceID === null || String(sequenceID).length === 0) {
      throw new Error('Facebook response did not contain viewer.message_threads.sync_sequence_id');
    }

    return String(sequenceID);
  }

  /**
   * Internal helper that fetches a page of inbox threads from the GraphQL
   * thread-list endpoint and returns raw normalised items together with the
   * raw response so callers can apply additional filters.
   *
   * @param {object} variables  - GraphQL variables forwarded verbatim.
   * @returns {Promise<ThreadListItem[]>}
   */
  async function fetchThreadPage(variables) {
    const body = buildFormBody(session, {
      doc_id:    '1349387578499440',
      variables: JSON.stringify(variables),
    });

    const res = await httpClient.post(GRAPH_API_BASE, body, {
      headers: JSON_HEADERS,
    });

    const raw     = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const lines   = raw.split('\n').filter((l) => l.trim().startsWith('{'));
    const objects = lines
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);

    const edges =
      objects[0]?.data?.viewer?.message_threads?.nodes ??
      objects[0]?.data?.viewer?.message_threads?.edges?.map((e) => e.node) ??
      [];

    return edges.map(normaliseThreadNode);
  }


  /**
   * Sends a text message to a thread (user or group).
   *
   * @param {string} threadID
   * @param {string} message
   * @returns {Promise<{ messageID: string }>}
   */
  /**
   * LightSpeed sender bound to this client's MQTT connection.
   *
   * Facebook removed the legacy `/messaging/send/` endpoint, so plain-text
   * messages go over MQTT when the client is listening. `null` when no MQTT
   * manager was supplied (the library then uses the legacy transport and
   * reports its failures honestly).
   *
   * @type {{sendText: Function, isAvailable: Function}|null}
   */
  const lightspeed = transportOptions.mqtt
    ? createLightSpeedSender({
      mqtt: transportOptions.mqtt,
      logger,
      timeoutMs: transportOptions.sendTimeoutMs,
    })
    : null;

  /**
   * Builds the legacy `messaging/send` form. Kept for attachments, emoji and
   * other payloads that have no LightSpeed task, and as a fallback for clients
   * that are not listening yet.
   *
   * @param {object} params
   * @param {string} params.threadID
   * @param {string} params.body
   * @param {string|null} [params.replyToMessageID]
   * @param {boolean} [params.hasAttachment=false]
   * @returns {string}
   */
  function buildSendForm({ threadID, body, replyToMessageID = null, hasAttachment = false }) {
    const otid = generateOfflineThreadingID();
    return buildFormBody(session, {
      client:                          'mercury',
      action_type:                     'ma-type:user-generated-message',
      author:                          `fbid:${session.data.userID}`,
      timestamp:                       String(Date.now()),
      timestamp_absolute:              'Today',
      timestamp_relative:              new Date().toLocaleTimeString(),
      timestamp_time_passed:           '0',
      is_unread:                       'false',
      is_cleared:                      'false',
      is_forward:                      'false',
      is_filtered_content:             'false',
      is_filtered_content_bh:          'false',
      is_filtered_content_account:     'false',
      is_filtered_content_quasar:      'false',
      is_filtered_content_invalid_app: 'false',
      is_spoof_warning:                'false',
      source:                          'source:chat:web',
      'source_tags[0]':                'source:chat',
      body,
      html_body:                       'false',
      ui_push_phase:                   'V3',
      status:                          '0',
      offline_threading_id:            otid,
      message_id:                      otid,
      threading_id:                    otid,
      'ephemeral_ttl_mode:':           '0',
      manual_retry_cnt:                '0',
      has_attachment:                  String(Boolean(hasAttachment)),
      thread_fbid:                     threadID,
      replied_to_message_id:           replyToMessageID ?? '',
    });
  }

  /**
   * Extracts the confirmed message ID from a legacy send response.
   *
   * @param {object} res
   * @returns {string|null}
   */
  function extractSentMessageID(res) {
    const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
    const match = /"message_id"\s*:\s*"([^"]+)"/.exec(text);
    return match ? match[1] : null;
  }

  /**
   * Sends a plain-text message, preferring Facebook's current LightSpeed
   * transport and falling back to the legacy HTTP endpoint only when no MQTT
   * connection is available.
   *
   * Resolves only when delivery is confirmed; every failure path throws a
   * `DeliveryError` (never `{ messageID: null }`).
   *
   * @param {object} params
   * @param {string} params.threadID
   * @param {string} params.body
   * @param {string|null} [params.replyToMessageID]
   * @param {boolean} [params.hasAttachment=false]
   * @param {string} [params.label='sendMessage']  Used in error messages.
   * @returns {Promise<{ messageID: string, transport: 'lightspeed'|'legacy-http' }>}
   */
  async function deliverText({ threadID, body, replyToMessageID = null, hasAttachment = false, label = 'sendMessage' }) {
    if (typeof threadID !== 'string' || threadID.trim() === '') {
      throw new DeliveryError(`${label}: threadID must be a non-empty string`, { reason: 'invalid-thread-id' });
    }
    if (typeof body !== 'string') {
      throw new DeliveryError(`${label}: message must be a string`, { reason: 'invalid-body' });
    }
    if (replyToMessageID != null && (typeof replyToMessageID !== 'string' || replyToMessageID.trim() === '')) {
      throw new DeliveryError(`${label}: replyToMessageID must be a non-empty string when provided`, { reason: 'invalid-reply-id' });
    }

    if (lightspeed && !hasAttachment && lightspeed.isAvailable()) {
      const result = await lightspeed.sendText({
        threadID,
        text: body,
        replyToMessageID,
        otid: generateOfflineThreadingID(),
      });
      return { messageID: result.messageID, transport: 'lightspeed' };
    }

    const form = buildSendForm({ threadID, body, replyToMessageID, hasAttachment });
    const res = await httpClient.post(MESSENGER_SEND, form, { headers: JSON_HEADERS });
    const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
    const messageID = extractSentMessageID(res);

    if (res.status >= 400) {
      const hint = res.status === 404
        ? ' Facebook has removed the legacy /messaging/send/ endpoint: connect the MQTT listener (client.listen()) so messages are sent over LightSpeed.'
        : '';
      throw new DeliveryError(
        `${label} failed (HTTP ${res.status}).${hint}`,
        {
          transport: 'legacy-http',
          reason: res.status === 404 ? 'endpoint-removed' : 'http-error',
          statusCode: res.status,
          body: text.slice(0, 300),
        },
      );
    }

    // Facebook can answer 200 with an application-level error payload.
    let parsed = null;
    try {
      parsed = parseFBResponse(res.data);
    } catch {
      parsed = null;
    }
    const appError = parsed && (parsed.error || (parsed.payload && parsed.payload.error));
    if (appError) {
      const detail = typeof appError === 'string' ? appError : JSON.stringify(appError);
      throw new DeliveryError(`${label} was rejected by Facebook: ${detail}`, {
        transport: 'legacy-http',
        reason: 'rejected',
        statusCode: res.status,
        body: text.slice(0, 300),
      });
    }

    if (!messageID) {
      throw new DeliveryError(
        `${label}: Facebook did not confirm the message with a message ID`,
        { transport: 'legacy-http', reason: 'unconfirmed', statusCode: res.status, body: text.slice(0, 300) },
      );
    }

    return { messageID, transport: 'legacy-http' };
  }

  async function sendMessage(threadID, message) {
    logger.debug(`Sending message to thread ${threadID}`);
    const { messageID, transport } = await deliverText({ threadID, body: message, label: 'sendMessage' });
    logger.debug(`Message sent over ${transport}, ID: ${messageID}`);
    return { messageID };
  }

  /**
   * Replies to a specific message within a thread.
   *
   * @param {string} threadID
   * @param {string} message
   * @param {string} replyToMessageID
   * @returns {Promise<{ messageID: string }>}
   */
  async function replyMessage(threadID, message, replyToMessageID) {
    logger.debug(`Replying to message ${replyToMessageID} in thread ${threadID}`);
    const { messageID, transport } = await deliverText({
      threadID,
      body: message,
      replyToMessageID,
      label: 'replyMessage',
    });
    logger.debug(`Reply sent over ${transport}, ID: ${messageID}`);
    return { messageID };
  }

  /**
   * Adds an emoji reaction to a message.
   *
   * @param {string} messageID
   * @param {string} threadID
   * @param {string} reaction - Unicode emoji; pass '' to remove.
   * @returns {Promise<void>}
   */
  async function reactToMessage(messageID, threadID, reaction) {
    // Accept the (messageID, reaction) shorthand: Facebook keys the reaction by
    // message ID, and `thread_fbid` is optional in the mutation.
    let thread = threadID == null ? '' : String(threadID);
    let target = reaction;
    if (target === undefined && typeof threadID === 'string' && !/^(\d{5,}|t_\d+)$/.test(threadID)) {
      target = threadID;
      thread = '';
    }
    if (typeof messageID !== 'string' || messageID.trim() === '') {
      throw new ValidationError('reactToMessage: messageID must be a non-empty string', { field: 'messageID' });
    }

    logger.debug(`Reacting to message ${messageID} with "${target}"`);

    const fields = {
      action:      target ? 'ADD_REACTION' : 'REMOVE_REACTION',
      message_id:  messageID,
      reaction:    target || '',
    };
    if (thread) fields.thread_fbid = thread;

    const body = buildFormBody(session, fields);

    const res = await httpClient.post(
      'https://www.facebook.com/webgraphql/mutation/?doc_id=1491398900900362',
      body,
      { headers: JSON_HEADERS }
    );

    if (res.status >= 400) {
      throw new Error(`Failed to react to message (HTTP ${res.status})`);
    }
  }

  /**
   * Unsends a message the authenticated user sent.
   *
   * @param {string} messageID
   * @returns {Promise<void>}
   */
  async function unsendMessage(messageID) {
    logger.debug(`Unsending message ${messageID}`);

    const body = buildFormBody(session, { message_id: messageID });

    const res = await httpClient.post(UNSEND_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to unsend message (HTTP ${res.status})`);
    }

    logger.debug(`Message ${messageID} unsent`);
  }

  /**
   * Fetches basic profile information for a Facebook user.
   *
   * @param {string} userID
   * @returns {Promise<UserInfo>}
   *
   * @typedef {object} UserInfo
   * @property {string} id
   * @property {string} name
   * @property {string} profilePictureURL
   * @property {string} gender
   * @property {string} vanity
   */
  async function fetchUserInfo(userID) {
    logger.debug(`Fetching user info for ${userID}`);

    const body = buildFormBody(session, {
      ids:    `[${userID}]`,
      fields: 'name,picture,gender,vanity',
    });

    const res = await httpClient.post(
      'https://www.facebook.com/chat/user_info/',
      body,
      { headers: JSON_HEADERS }
    );

    const parsed  = parseFBResponse(res.data);
    const payload = parsed?.payload?.profiles ?? parsed?.payload ?? {};
    const profile = payload[userID] ?? {};

    return {
      id:                userID,
      name:              profile.name ?? '',
      profilePictureURL: profile.thumbSrc ?? profile.picture?.uri ?? '',
      gender:            profile.gender ?? 'unknown',
      vanity:            profile.vanity ?? '',
    };
  }

  /**
   * Fetches information about a Messenger thread.
   *
   * @param {string} threadID
   * @returns {Promise<ThreadInfo>}
   *
   * @typedef {object} ThreadInfo
   * @property {string}   id
   * @property {string}   name
   * @property {boolean}  isGroup
   * @property {string[]} participantIDs
   * @property {string}   imageSrc
   * @property {number}   messageCount
   */
  async function fetchThreadInfo(threadID, options = {}) {
    if (typeof threadID !== 'string' || threadID.trim() === '') {
      throw new ThreadInfoError('fetchThreadInfo: threadID must be a non-empty string', { threadID: String(threadID) });
    }
    const id = threadID.trim();
    const attempts = Number.isInteger(options.retries) ? Math.min(Math.max(options.retries, 0), 5) + 1 : 3;
    const baseDelayMs = Number.isInteger(options.retryDelayMs) ? options.retryDelayMs : 250;

    logger.debug(`Fetching thread info for ${id}`);

    // `/chat/thread_info/` is a legacy endpoint that now answers 500. The
    // Messenger AJAX endpoint below is the one the web client uses (and the one
    // this library already uses for history).
    let lastError = null;
    let lastStatus = null;
    let lastBody = '';

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let res;
      try {
        res = await httpClient.post(THREAD_INFO_URL, buildThreadInfoForm(id), { headers: JSON_HEADERS });
      } catch (err) {
        lastError = err;
        if (attempt < attempts) {
          await sleep(baseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        break;
      }

      lastStatus = res.status;
      lastBody = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');

      // 5xx and 429 are the transient classes worth retrying; 4xx is permanent.
      const transient = res.status >= 500 || res.status === 429;
      if (transient && attempt < attempts) {
        logger.warn(`thread_info attempt ${attempt} got HTTP ${res.status}; retrying`);
        await sleep(baseDelayMs * 2 ** (attempt - 1));
        continue;
      }

      if (res.status >= 400) {
        throw new ThreadInfoError(
          `fetchThreadInfo: Facebook returned HTTP ${res.status} for thread ${id}`,
          { threadID: id, statusCode: res.status, attempts: attempt, body: lastBody.slice(0, 300) },
        );
      }

      const parsed = parseThreadInfoResponse(lastBody);
      if (!parsed) {
        throw new ThreadInfoError(
          `fetchThreadInfo: the response for thread ${id} was not valid JSON`,
          { threadID: id, statusCode: res.status, attempts: attempt, body: lastBody.slice(0, 300) },
        );
      }
      if (parsed.error) {
        throw new ThreadInfoError(
          `fetchThreadInfo: Facebook rejected the lookup: ${typeof parsed.error === 'string' ? parsed.error : JSON.stringify(parsed.error).slice(0, 200)}`,
          { threadID: id, statusCode: res.status, attempts: attempt, body: lastBody.slice(0, 300) },
        );
      }

      const thread = (parsed.payload && Array.isArray(parsed.payload.threads)) ? parsed.payload.threads[0] : null;
      if (!thread) {
        throw new ThreadInfoError(
          `fetchThreadInfo: Facebook returned no thread data for ${id}`,
          { threadID: id, statusCode: res.status, attempts: attempt, body: lastBody.slice(0, 300) },
        );
      }

      const participantIDs = (thread.participants ?? []).map((participant) => (
        typeof participant === 'object' ? participant.fbid ?? participant.id ?? '' : String(participant)
      )).filter(Boolean);

      return {
        id,
        name: thread.name ?? '',
        isGroup: thread.thread_type === 'GROUP',
        participantIDs,
        imageSrc: thread.image_src ?? thread.image?.src ?? '',
        messageCount: thread.message_count ?? 0,
        threadType: thread.thread_type ?? null,
        folder: thread.folder ?? null,
        isArchived: Boolean(thread.is_archived),
        muteUntil: thread.mute_until ?? null,
        attempts: attempt,
      };
    }

    throw new ThreadInfoError(
      `fetchThreadInfo: could not read thread ${id} after ${attempts} attempt(s)` +
      (lastError ? `: ${lastError.message}` : ''),
      {
        threadID: id,
        statusCode: lastStatus ?? undefined,
        attempts,
        body: lastBody ? lastBody.slice(0, 300) : undefined,
        cause: lastError || undefined,
      },
    );
  }

  /**
   * Builds the Mercury thread_info form. Facebook expects either
   * `threads[user_fbids][0]` (one-to-one) or `threads[thread_fbids][0]` (group
   * threads); both are sent because the two are indistinguishable by ID alone.
   *
   * @param {string} threadID
   * @returns {string}
   */
  function buildThreadInfoForm(threadID) {
    return buildFormBody(session, {
      client: 'mercury',
      [`threads[user_fbids][0]`]: threadID,
      [`threads[thread_fbids][0]`]: threadID,
      include_thread_info: '1',
    });
  }

  /**
   * Parses a thread_info body, tolerating the `for(;;);` prefix.
   *
   * @param {string} body
   * @returns {object|null}
   */
  function parseThreadInfoResponse(body) {
    try {
      return parseFBResponse(body);
    } catch {
      return null;
    }
  }


  /**
   * Marks a conversation thread as read.
   *
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function markAsRead(threadID) {
    logger.debug(`Marking thread ${threadID} as read`);

    const body = buildFormBody(session, {
      [`ids[${threadID}]`]:  'true',
      watermarkTimestamp:    String(Date.now()),
      shouldSendReadReceipt: '1',
      state:                 'true',
    });

    const res = await httpClient.post(MARK_READ_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to mark thread as read (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} marked as read`);
  }

  /**
   * Marks a conversation thread as unread.
   *
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function markAsUnread(threadID) {
    logger.debug(`Marking thread ${threadID} as unread`);

    const body = buildFormBody(session, {
      [`ids[${threadID}]`]:  'false',
      watermarkTimestamp:    String(Date.now()),
      shouldSendReadReceipt: '0',
      state:                 'false',
    });

    const res = await httpClient.post(MARK_READ_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to mark thread as unread (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} marked as unread`);
  }

  /**
   * Sends a typing indicator to a thread.
   *
   * @param {string}  threadID
   * @param {boolean} [isGroup=false]
   * @returns {Promise<void>}
   */
  async function startTyping(threadID, isGroup = false) {
    logger.debug(`Sending typing indicator to thread ${threadID}`);

    const body = buildFormBody(session, {
      typ:    '1',
      thread: threadID,
      to:     isGroup ? '' : threadID,
      source: 'mercury-chat',
    });

    const res = await httpClient.post(TYPING_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to send typing indicator (HTTP ${res.status})`);
    }
  }

  /**
   * Stops the typing indicator for a thread.
   *
   * @param {string}  threadID
   * @param {boolean} [isGroup=false]
   * @returns {Promise<void>}
   */
  async function stopTyping(threadID, isGroup = false) {
    logger.debug(`Stopping typing indicator on thread ${threadID}`);

    const body = buildFormBody(session, {
      typ:    '0',
      thread: threadID,
      to:     isGroup ? '' : threadID,
      source: 'mercury-chat',
    });

    const res = await httpClient.post(TYPING_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to stop typing indicator (HTTP ${res.status})`);
    }
  }

  /**
   * Fetches the authenticated user's inbox thread list.
   *
   * @param {object} [options={}]
   * @param {number} [options.limit=20]
   * @returns {Promise<ThreadListItem[]>}
   *
   * @note The underlying GraphQL endpoint uses cursor-based pagination (`before`
   * timestamp), not integer offsets.  Offset-based paging is not supported by
   * this endpoint; use `fetchMessageHistory`'s `before` option for paged reads.
   */
  async function fetchThreadList({ limit = 20 } = {}) {
    logger.debug(`Fetching thread list (limit ${limit})`);

    return fetchThreadPage({
      limit,
      before:                  null,
      tags:                    ['INBOX'],
      includeDeliveryReceipts: true,
      includeSeqID:            false,
    });
  }

  /**
   * Fetches the full Facebook profile for a user.
   *
   * @param {string} userID
   * @returns {Promise<UserProfile>}
   *
   * @typedef {object} UserProfile
   * @property {string}   id
   * @property {string}   name
   * @property {string}   vanity
   * @property {string}   profilePictureURL
   * @property {string}   coverPhotoURL
   * @property {string}   bio
   * @property {string}   gender
   * @property {string}   location
   * @property {string}   hometown
   * @property {string}   relationship
   * @property {string[]} work
   * @property {string[]} education
   * @property {string}   website
   */
  async function fetchUserProfile(userID) {
    logger.debug(`Fetching full profile for user ${userID}`);

    const data = await graphql('4221144941262266', {
      userID,
      scale:            1,
      profile_tab_type: 'ABOUT',
    }).catch(() => null);

    const basicInfo = await fetchUserInfo(userID);
    const actor     = data?.user ?? data?.node ?? {};

    return {
      id:                userID,
      name:              basicInfo.name,
      vanity:            basicInfo.vanity,
      profilePictureURL: basicInfo.profilePictureURL,
      coverPhotoURL:     actor.cover_photo?.photo?.image?.uri ?? '',
      bio:               actor.biography?.text ?? actor.about_me?.text ?? '',
      gender:            basicInfo.gender,
      location:          actor.current_city?.name ?? actor.location?.city ?? '',
      hometown:          actor.hometown?.name ?? '',
      relationship:      actor.relationship_status ?? '',
      work:              (actor.work?.nodes ?? []).map((w) => w.employer?.name ?? '').filter(Boolean),
      education:         (actor.education?.nodes ?? []).map((e) => e.school?.name ?? '').filter(Boolean),
      website:           actor.websites?.nodes?.[0]?.uri ?? '',
    };
  }

  /**
   * Searches for Facebook users by name or username.
   *
   * @param {string} query
   * @param {object} [options={}]
   * @param {number} [options.limit=10]
   * @returns {Promise<SearchResult[]>}
   *
   * @typedef {object} SearchResult
   * @property {string} id
   * @property {string} name
   * @property {string} profilePictureURL
   * @property {string} vanity
   * @property {string} type
   */
  async function searchUsers(query, { limit = 10 } = {}) {
    logger.debug(`Searching users with query: "${query}"`);

    const res = await httpClient.get(SEARCH_URL, {
      params: {
        value:        query,
        existing_ids: '[]',
        hash:         '',
        chat_type:    'user',
        __user:       session.data.userID,
        __a:          '1',
        fb_dtsg_ag:   session.data.fbDtsgAg,
        lsd:          session.data.siteData,
      },
      headers: {
        ...JSON_HEADERS,
        referer: 'https://www.facebook.com/messages/',
      },
    });

    const parsed  = parseFBResponse(res.data);
    const entries = parsed?.payload?.entries ?? parsed?.entries ?? [];

    return entries
      .slice(0, limit)
      .map((entry) => ({
        id:                entry.uid ?? entry.id ?? '',
        name:              entry.text ?? entry.name ?? '',
        profilePictureURL: entry.photo ?? entry.picture_url ?? '',
        vanity:            entry.path?.replace('/', '') ?? '',
        type:              entry.type ?? 'user',
      }))
      .filter((r) => r.id !== '');
  }

  /**
   * Fetches the authenticated user's friend list.
   *
   * @param {object} [options={}]
   * @param {number} [options.limit=500]
   * @returns {Promise<FriendEntry[]>}
   *
   * @typedef {object} FriendEntry
   * @property {string} id
   * @property {string} name
   * @property {string} vanity
   * @property {string} profilePictureURL
   * @property {string} gender
   */
  async function fetchFriendList({ limit = 500 } = {}) {
    logger.debug('Fetching friend list');

    const body = buildFormBody(session, { viewer: session.data.userID });

    const res = await httpClient.post(FRIEND_LIST_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status === 404 || res.status === 403) {
      logger.warn('fetchFriendList: endpoint not available for this account type');
      return [];
    }

    if (res.status >= 400) {
      throw new Error(`Failed to fetch friend list (HTTP ${res.status})`);
    }

    const parsed   = parseFBResponse(res.data);
    const profiles = parsed?.payload?.profiles ?? {};

    return Object.entries(profiles)
      .slice(0, limit)
      .map(([id, p]) => ({
        id,
        name:              p.name ?? '',
        vanity:            p.vanity ?? '',
        profilePictureURL: p.thumbSrc ?? p.picture?.uri ?? '',
        gender:            p.gender ?? 'unknown',
      }));
  }


  /**
   * Creates a new Messenger group conversation.
   *
   * @param {string[]} participantIDs - At least 2 user IDs.
   * @param {string}   [name='']
   * @returns {Promise<CreateGroupResult>}
   *
   * @typedef {object} CreateGroupResult
   * @property {string}   threadID
   * @property {string}   name
   * @property {string[]} participantIDs
   */
  async function createGroup(participantIDs, name = '') {
    if (!Array.isArray(participantIDs) || participantIDs.length < 2) {
      throw new TypeError('createGroup requires at least 2 participant IDs');
    }

    logger.debug(`Creating group with ${participantIDs.length} participants`);

    const extra = {};
    participantIDs.forEach((id, idx) => { extra[`ids[${idx}]`] = String(id); });
    if (name) extra.thread_name = name;

    const body = buildFormBody(session, {
      client:      'mercury',
      action_type: 'ma-type:user-generated-message',
      ...extra,
    });

    const res = await httpClient.post(GROUP_CREATE_URL, body, {
      headers: JSON_HEADERS,
    });

    const text    = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const cleaned = text.replace(/^for\s*\(;;\);/, '');

    let parsed;
    try { parsed = JSON.parse(cleaned); } catch { parsed = {}; }

    const payload  = parsed?.payload ?? {};
    const threadID =
      payload.thread_fbid ??
      payload.threadID    ??
      (text.match(/"thread_fbid"\s*:\s*"?(\d+)"?/)?.[1]) ??
      null;

    if (!threadID && res.status >= 400) {
      throw new Error(`Failed to create group (HTTP ${res.status})`);
    }

    logger.info(`Group created. Thread ID: ${threadID}`);
    return {
      threadID:       String(threadID ?? ''),
      name:           payload.name ?? name,
      participantIDs: [...participantIDs],
    };
  }

  /**
   * Adds one or more members to an existing group thread.
   *
   * @param {string}   threadID
   * @param {string[]} userIDs
   * @returns {Promise<void>}
   */
  async function addMembers(threadID, userIDs) {
    if (!Array.isArray(userIDs) || userIDs.length === 0) {
      throw new TypeError('addMembers requires a non-empty array of user IDs');
    }

    logger.debug(`Adding ${userIDs.length} member(s) to thread ${threadID}`);

    const extra = { thread_fbid: threadID };
    userIDs.forEach((id, idx) => { extra[`ids[${idx}]`] = String(id); });

    const body = buildFormBody(session, extra);
    const res  = await httpClient.post(GROUP_ADD_MEMBER_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to add members (HTTP ${res.status})`);
    }

    logger.debug(`Members added to thread ${threadID}`);
  }

  /**
   * Removes a single member from a group thread.
   *
   * @param {string} threadID
   * @param {string} userID
   * @returns {Promise<void>}
   */
  async function removeMember(threadID, userID) {
    logger.debug(`Removing user ${userID} from thread ${threadID}`);

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      uid:         String(userID),
    });

    const res = await httpClient.post(GROUP_REMOVE_MEMBER_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to remove member (HTTP ${res.status})`);
    }

    logger.debug(`User ${userID} removed from thread ${threadID}`);
  }

  /**
   * Renames a group conversation thread.
   *
   * @param {string} threadID
   * @param {string} name
   * @returns {Promise<void>}
   */
  async function renameGroup(threadID, name) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new TypeError('renameGroup: name must be a non-empty string');
    }

    logger.debug(`Renaming thread ${threadID} to "${name}"`);

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      thread_name: name.trim(),
    });

    const res = await httpClient.post(GROUP_NAME_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to rename group (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} renamed to "${name}"`);
  }

  /**
   * Changes the emoji icon of a group or 1:1 conversation.
   *
   * @param {string} threadID
   * @param {string} emoji
   * @returns {Promise<void>}
   */
  async function changeGroupEmoji(threadID, emoji) {
    if (typeof emoji !== 'string' || emoji.trim() === '') {
      throw new TypeError('changeGroupEmoji: emoji must be a non-empty string');
    }

    logger.debug(`Setting emoji for thread ${threadID} to "${emoji}"`);

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      emoji:       emoji.trim(),
    });

    const res = await httpClient.post(GROUP_EMOJI_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to change group emoji (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} emoji set to "${emoji}"`);
  }

  /**
   * Changes the group photo for a group thread.
   *
   * @param {string}                              threadID
   * @param {import('./upload').AttachmentSource} imageSource
   * @returns {Promise<void>}
   */
  async function changeGroupPhoto(threadID, imageSource) {
    logger.debug(`Changing photo for thread ${threadID}`);

    const [uploaded] = await uploadAttachments(
      [imageSource],
      session,
      httpClient,
      logger.child('Upload')
    );

    // ✅ Validation: tiyaking may attachment ID
    if (!uploaded || !uploaded.attachmentID) {
      throw new Error('Failed to upload group image');
    }

    // ✅ Validation: tiyaking image ang na-upload
    if (uploaded.attachmentType !== 'image') {
      throw new Error(
        `Expected image attachment but received "${uploaded.attachmentType || 'unknown'}"`
      );
    }

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      image_id: uploaded.attachmentID,
    });

    const res = await httpClient.post(GROUP_IMAGE_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to change group photo (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} photo updated`);
  }

  /**
   * Fetches detailed participant information for a thread.
   *
   * @param {string} threadID
   * @returns {Promise<ThreadParticipant[]>}
   *
   * @typedef {object} ThreadParticipant
   * @property {string}  id
   * @property {string}  name
   * @property {string}  profilePictureURL
   * @property {string}  gender
   * @property {string}  vanity
   * @property {boolean} isAdmin
   * @property {string}  nickname
   */
  async function fetchThreadParticipants(threadID) {
    logger.debug(`Fetching participants for thread ${threadID}`);

    const threadInfo = await fetchThreadInfo(threadID);
    if (threadInfo.participantIDs.length === 0) return [];

    const body = buildFormBody(session, {
      ids:    JSON.stringify(threadInfo.participantIDs),
      fields: 'name,picture,gender,vanity',
    });

    const res = await httpClient.post(
      'https://www.facebook.com/chat/user_info/',
      body,
      { headers: JSON_HEADERS }
    );

    const parsed   = parseFBResponse(res.data);
    const profiles = parsed?.payload?.profiles ?? parsed?.payload ?? {};

    const threadMeta = await graphql('1508526735892416', {
      threadID,
      withAdminInfo: true,
    }).catch(() => null);

    const adminIDs    = new Set((threadMeta?.thread?.admin_ids ?? []).map(String));
    const nicknames   = threadMeta?.thread?.customization_info?.participant_customizations ?? [];
    const nicknameMap = {};
    for (const nc of nicknames) {
      nicknameMap[nc.participant_id] = nc.nickname ?? '';
    }

    return threadInfo.participantIDs.map((id) => {
      const p = profiles[id] ?? {};
      return {
        id,
        name:              p.name ?? '',
        profilePictureURL: p.thumbSrc ?? p.picture?.uri ?? '',
        gender:            p.gender ?? 'unknown',
        vanity:            p.vanity ?? '',
        isAdmin:           adminIDs.has(id),
        nickname:          nicknameMap[id] ?? '',
      };
    });
  }

  /**
   * Sends a single image to a thread.
   *
   * @param {string}                              threadID
   * @param {import('./upload').AttachmentSource} imageSource
   * @param {string}                              [caption='']
   * @returns {Promise<{ messageID: string }>}
   */
  async function sendImage(threadID, imageSource, caption = '') {
    logger.debug(`Sending image to thread ${threadID}`);

    const [uploaded] = await uploadAttachments(
      [imageSource],
      session,
      httpClient,
      logger.child('Upload')
    );

    // ✅ Validation: tiyaking may attachment ID
    if (!uploaded || !uploaded.attachmentID) {
      throw new Error('Failed to upload image');
    }

    // ✅ Validation: tiyaking image ang na-upload
    if (uploaded.attachmentType !== 'image') {
      throw new Error(
        `Expected image attachment but received "${uploaded.attachmentType || 'unknown'}"`
      );
    }

    const body = buildFormBody(session, {
      action_type: 'ma-type:user-generated-message',
      thread_fbid: threadID,
      body: caption,
      has_attachment: 'true',
      message_id: generateOfflineThreadingID(),
      client: 'mercury',
      timestamp: String(Date.now()),
      image_ids: uploaded.attachmentID,
    });

    const res = await httpClient.post(MESSENGER_SEND, body, {
      headers: JSON_HEADERS,
    });

    const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const msgIDMatch = text.match(/"message_id"\s*:\s*"([^"]+)"/);
    const messageID = msgIDMatch ? msgIDMatch[1] : null;

    if (!messageID && res.status >= 400) {
      throw new Error(`Failed to send image (HTTP ${res.status})`);
    }

    logger.debug(`Image sent. Message ID: ${messageID}`);
    return { messageID };
  }

  /**
   * Uploads one or more files and sends them as attachments to a thread.
   *
   * @param {string}                                threadID
   * @param {import('./upload').AttachmentSource[]} sources - 1–25 items.
   * @param {string}                                [caption='']
   * @returns {Promise<{ messageID: string }>}
   */
  async function sendAttachments(threadID, sources, caption = '') {
    if (!Array.isArray(sources) || sources.length === 0) {
      throw new TypeError('sendAttachments requires a non-empty array of AttachmentSource objects');
    }
    if (sources.length > 25) {
      throw new TypeError('sendAttachments: Facebook allows a maximum of 25 attachments per message');
    }

    logger.debug(`Uploading ${sources.length} attachment(s) for thread ${threadID}`);

    const uploaded = await uploadAttachments(
      sources,
      session,
      httpClient,
      logger.child('Upload')
    );

    const extra = {
      action_type:    'ma-type:user-generated-message',
      thread_fbid:    threadID,
      body:           caption,
      has_attachment: 'true',
      message_id:     generateOfflineThreadingID(),
      client:         'mercury',
      timestamp:      String(Date.now()),
    };

    uploaded.forEach(({ attachmentID, attachmentType }, idx) => {
      switch (attachmentType) {
        case 'image':
          extra[`image_ids[${idx}]`] = attachmentID;
          break;

        case 'video':
          extra[`video_ids[${idx}]`] = attachmentID;
          break;

        case 'audio':
          extra[`audio_ids[${idx}]`] = attachmentID;
          break;

        default:
          extra[`file_ids[${idx}]`] = attachmentID;
          break;
      }
    });

    const body = buildFormBody(session, extra);
    const res  = await httpClient.post(MESSENGER_SEND, body, {
      headers: JSON_HEADERS,
    });

    const text       = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const msgIDMatch = text.match(/"message_id"\s*:\s*"([^"]+)"/);
    const messageID  = msgIDMatch ? msgIDMatch[1] : null;

    if (!messageID && res.status >= 400) {
      throw new Error(`Failed to send attachments (HTTP ${res.status})`);
    }

    logger.debug(`Attachments sent. Message ID: ${messageID}`);
    return { messageID };
  }


  /**
   * Searches for messages within a thread matching a keyword query.
   *
   * @param {string} threadID
   * @param {string} query
   * @param {object} [options={}]
   * @param {number} [options.limit=20]
   * @returns {Promise<MessageSearchResult[]>}
   *
   * @typedef {object} MessageSearchResult
   * @property {string}   messageID
   * @property {string}   threadID
   * @property {string}   senderID
   * @property {string}   senderName
   * @property {string}   body
   * @property {number}   timestamp
   * @property {NormalisedAttachment[]} attachments
   */
  async function searchMessages(threadID, query, { limit = 20 } = {}) {
    if (!query || typeof query !== 'string' || query.trim() === '') {
      throw new TypeError('searchMessages: query must be a non-empty string');
    }

    logger.debug(`Searching messages in thread ${threadID} for: "${query}"`);

    const body = buildFormBody(session, {
      query:       query.trim(),
      thread_fbid: threadID,
      offset:      '0',
      limit:       String(limit),
    });

    const res = await httpClient.post(MSG_SEARCH_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Message search failed (HTTP ${res.status})`);
    }

    const parsed   = parseFBResponse(res.data);
    const messages = parsed?.payload?.messages ?? parsed?.payload ?? [];

    return (Array.isArray(messages) ? messages : Object.values(messages))
      .slice(0, limit)
      .map((msg) => ({
        messageID:   msg.message_id ?? msg.messageID ?? '',
        threadID:    String(msg.thread_fbid ?? threadID),
        senderID:    String(msg.author?.replace('fbid:', '') ?? msg.senderID ?? ''),
        senderName:  msg.author_name ?? msg.senderName ?? '',
        body:        msg.body ?? msg.text ?? '',
        timestamp:   Number(msg.timestamp ?? msg.time ?? 0),
        attachments: (msg.attachments ?? []).map(normaliseAttachment),
      }))
      .filter((m) => m.messageID !== '');
  }

  /**
   * Fetches a page of message history for a thread, ordered newest-first.
   *
   * @param {string} threadID
   * @param {object} [options={}]
   * @param {number} [options.limit=20]
   * @param {number} [options.before]
   * @returns {Promise<MessageHistoryPage>}
   *
   * @typedef {object} MessageHistoryPage
   * @property {HistoryMessage[]} messages
   * @property {boolean}          hasMore
   * @property {number|null}      nextBefore
   *
   * @typedef {object} HistoryMessage
   * @property {string}   messageID
   * @property {string}   threadID
   * @property {string}   senderID
   * @property {string}   body
   * @property {number}   timestamp
   * @property {boolean}  isUnsent
   * @property {NormalisedAttachment[]} attachments
   * @property {object[]} reactions
   * @property {string|null} replyToMessageID
   */
  async function fetchMessageHistory(threadID, { limit = 20, before } = {}) {
    logger.debug(
      `Fetching message history for thread ${threadID} ` +
      `(limit ${limit}${before ? `, before ${before}` : ''})`
    );

    const extra = {
      id:             threadID,
      messages_limit: String(limit),
      manual:         '0',
    };

    if (before !== undefined) extra.timestamp = String(before);

    const body = buildFormBody(session, extra);
    const res  = await httpClient.post(MSG_HISTORY_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to fetch message history (HTTP ${res.status})`);
    }

    const parsed  = parseFBResponse(res.data);
    const payload = parsed?.payload ?? {};
    const rawMsgs = payload.actions ?? payload.messages ?? [];

    const messages = (Array.isArray(rawMsgs) ? rawMsgs : Object.values(rawMsgs))
      .map((msg) => ({
        messageID:        msg.message_id ?? msg.messageID ?? '',
        threadID:         String(msg.thread_fbid ?? threadID),
        senderID:         String(msg.author?.replace('fbid:', '') ?? msg.senderID ?? ''),
        body:             msg.body ?? msg.text ?? '',
        timestamp:        Number(msg.timestamp ?? 0),
        isUnsent:         Boolean(msg.is_unsent ?? false),
        attachments:      (msg.attachments ?? []).map(normaliseAttachment),
        reactions:        msg.message_reactions ?? msg.reactions ?? [],
        replyToMessageID: msg.replied_to_message?.message_id ?? null,
      }))
      .filter((m) => m.messageID !== '');

    const oldestTimestamp = messages.length > 0
      ? Math.min(...messages.map((m) => m.timestamp))
      : null;

    return {
      messages,
      hasMore:    payload.has_more_before ?? messages.length === limit,
      nextBefore: oldestTimestamp,
    };
  }

  /**
   * Forwards an existing message to one or more destination threads.
   *
   * @param {string}   messageID
   * @param {string}   sourceThreadID
   * @param {string[]} destThreadIDs
   * @returns {Promise<ForwardResult[]>}
   *
   * @typedef {object} ForwardResult
   * @property {string} threadID
   * @property {string} messageID
   */
  async function forwardMessage(messageID, sourceThreadID, destThreadIDs) {
    if (!Array.isArray(destThreadIDs) || destThreadIDs.length === 0) {
      throw new TypeError('forwardMessage: destThreadIDs must be a non-empty array');
    }

    logger.debug(`Forwarding message ${messageID} to ${destThreadIDs.length} thread(s)`);

    const history  = await fetchMessageHistory(sourceThreadID, { limit: 50 });
    const original = history.messages.find((m) => m.messageID === messageID);

    if (!original) {
      throw new Error(
        `Message ${messageID} not found in the last 50 messages of thread ${sourceThreadID}`
      );
    }

    const results = [];

    for (const destThreadID of destThreadIDs) {
      const forwardedSources = [];

      for (const att of original.attachments) {
        if (att.url) {
          try {
            const dl = await downloadFile(att.url, httpClient, logger.child('Download'));
            forwardedSources.push({
              data:     dl.buffer,
              filename: att.filename || 'attachment',
              mimeType: att.mimeType || dl.mimeType,
            });
          } catch (err) {
            logger.warn(`Could not re-download attachment ${att.id}: ${err.message}`);
          }
        }
      }

      let result;
      if (forwardedSources.length > 0) {
        result = await sendAttachments(destThreadID, forwardedSources, original.body);
      } else {
        result = await sendMessage(destThreadID, original.body || '[Forwarded message]');
      }

      results.push({ threadID: destThreadID, messageID: result.messageID });
    }

    return results;
  }

  /**
   * Sends a quote-reply embedding a preview of the original message text.
   *
   * @param {string} threadID
   * @param {string} replyToMessageID
   * @param {string} quoteText
   * @param {string} replyBody
   * @returns {Promise<{ messageID: string }>}
   */
  async function quoteReply(threadID, replyToMessageID, quoteText, replyBody) {
    if (typeof replyBody !== 'string' || replyBody.trim() === '') {
      throw new DeliveryError('quoteReply: replyBody must be a non-empty string', { reason: 'invalid-body' });
    }

    logger.debug(`Sending quote-reply to message ${replyToMessageID} in thread ${threadID}`);

    const quotedBody = quoteText
      ? `> ${quoteText.split('\n').join('\n> ')}\n${replyBody.trim()}`
      : replyBody.trim();

    const { messageID, transport } = await deliverText({
      threadID,
      body: quotedBody,
      replyToMessageID,
      label: 'quoteReply',
    });
    logger.debug(`Quote-reply sent over ${transport}, ID: ${messageID}`);
    return { messageID };
  }

  /**
   * Uploads an audio file and sends it as a voice message.
   *
   * @param {string}                              threadID
   * @param {import('./upload').AttachmentSource} audioSource
   * @returns {Promise<{ messageID: string }>}
   */
  async function sendVoiceMessage(threadID, audioSource) {
    logger.debug(`Sending voice message to thread ${threadID}`);

    const [uploaded] = await uploadAttachments(
      [audioSource],
      session,
      httpClient,
      logger.child('Upload')
    );

    if (!uploaded || !uploaded.attachmentID) {
      throw new Error('Failed to upload voice attachment');
    }

    if (uploaded.attachmentType !== 'audio') {
      throw new Error(
        `Expected audio attachment but received "${uploaded.attachmentType || 'unknown'}"`
      );
    }

    const body = buildFormBody(session, {
      action_type: 'ma-type:user-generated-message',
      thread_fbid: threadID,
      body: '',
      has_attachment: 'true',
      message_id: generateOfflineThreadingID(),
      client: 'mercury',
      timestamp: String(Date.now()),
      audio_ids: uploaded.attachmentID,
    });

    const res = await httpClient.post(MESSENGER_SEND, body, {
      headers: JSON_HEADERS,
    });

    const text       = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const msgIDMatch = text.match(/"message_id"\s*:\s*"([^"]+)"/);
    const messageID  = msgIDMatch ? msgIDMatch[1] : null;

    if (!messageID && res.status >= 400) {
      throw new Error(`Failed to send voice message (HTTP ${res.status})`);
    }

    logger.debug(`Voice message sent. ID: ${messageID}`);
    return { messageID };
  }

  /**
   * Uploads a document and sends it to a thread.
   *
   * @param {string}                              threadID
   * @param {import('./upload').AttachmentSource} documentSource
   * @param {string}                              [caption='']
   * @returns {Promise<{ messageID: string }>}
   */
  async function sendDocument(threadID, documentSource, caption = '') {
    logger.debug(`Sending document to thread ${threadID}`);

    const [uploaded] = await uploadAttachments(
      [documentSource],
      session,
      httpClient,
      logger.child('Upload')
    );

    if (!uploaded || !uploaded.attachmentID) {
      throw new Error('Failed to upload document attachment');
    }

    if (uploaded.attachmentType !== 'file') {
      throw new Error(
        `Expected file attachment but received "${uploaded.attachmentType || 'unknown'}"`
      );
    }

    const body = buildFormBody(session, {
      action_type: 'ma-type:user-generated-message',
      thread_fbid: threadID,
      body: caption,
      has_attachment: 'true',
      message_id: generateOfflineThreadingID(),
      client: 'mercury',
      timestamp: String(Date.now()),
      file_ids: uploaded.attachmentID,
    });

    const res = await httpClient.post(MESSENGER_SEND, body, {
      headers: JSON_HEADERS,
    });

    const text       = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const msgIDMatch = text.match(/"message_id"\s*:\s*"([^"]+)"/);
    const messageID  = msgIDMatch ? msgIDMatch[1] : null;

    if (!messageID && res.status >= 400) {
      throw new Error(`Failed to send document (HTTP ${res.status})`);
    }

    logger.debug(`Document sent. ID: ${messageID}`);
    return { messageID };
  }

  /**
   * Downloads one or more attachment URLs to disk or into memory.
   *
   * @param {Array<{url:string, filename?:string}>} items
   * @param {object} [options={}]
   * @param {string} [options.destDir]
   * @returns {Promise<import('./download').DownloadResult[]>}
   */
  async function downloadAttachments(items, { destDir } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new TypeError('downloadAttachments: items must be a non-empty array');
    }

    logger.debug(
      `Downloading ${items.length} attachment(s)` +
      `${destDir ? ` to ${destDir}` : ' into memory'}`
    );

    return downloadFiles(items, httpClient, logger.child('Download'), { destDir });
  }

  /**
   * Fetches shared media for a thread, paginated by attachment type.
   *
   * @param {string} threadID
   * @param {object} [options={}]
   * @param {'images'|'videos'|'files'|'audio'|'all'} [options.type='all']
   * @param {number} [options.limit=20]
   * @param {number} [options.offset=0]
   * @returns {Promise<SharedMediaPage>}
   *
   * @typedef {object} SharedMediaPage
   * @property {NormalisedAttachment[]} items
   * @property {boolean}                hasMore
   * @property {number}                 total
   */
  async function fetchSharedMedia(threadID, { type = 'all', limit = 20, offset = 0 } = {}) {
    logger.debug(`Fetching shared media (${type}) for thread ${threadID}`);

    const typeMap = { images: '1', videos: '4', files: '3', audio: '5', all: '' };

    if (!Object.keys(typeMap).includes(type)) {
      throw new TypeError(
        `fetchSharedMedia: type must be one of: ${Object.keys(typeMap).join(', ')}`
      );
    }

    const extra = {
      thread_fbid: threadID,
      offset:      String(offset),
      limit:       String(limit),
    };

    if (typeMap[type]) extra.attach_type = typeMap[type];

    const body = buildFormBody(session, extra);
    const res  = await httpClient.post(SHARED_MEDIA_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to fetch shared media (HTTP ${res.status})`);
    }

    const parsed   = parseFBResponse(res.data);
    const payload  = parsed?.payload ?? {};
    const rawItems = payload.attachments ?? payload.items ?? [];
    const total    = Number(payload.total_count ?? payload.total ?? rawItems.length);
    const hasMore  = offset + limit < total;

    const items = (Array.isArray(rawItems) ? rawItems : Object.values(rawItems))
      .map(normaliseAttachment)
      .filter((a) => a.id !== '');

    return { items, hasMore, total };
  }


  /**
   * Changes the in-thread nickname for a participant.
   *
   * @param {string} threadID
   * @param {string} userID
   * @param {string} nickname - '' to clear.
   * @returns {Promise<void>}
   */
  async function changeNickname(threadID, userID, nickname) {
    if (typeof nickname !== 'string') {
      throw new TypeError('changeNickname: nickname must be a string (use "" to clear)');
    }

    logger.debug(
      `Setting nickname for user ${userID} in thread ${threadID}` +
      ` to "${nickname || '(cleared)'}"`
    );

    const body = buildFormBody(session, {
      thread_fbid:    threadID,
      participant_id: String(userID),
      nickname,
    });

    const res = await httpClient.post(GROUP_NICKNAME_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to change nickname (HTTP ${res.status})`);
    }

    logger.debug(`Nickname updated for user ${userID} in thread ${threadID}`);
  }

  /**
   * Promotes a group participant to admin.
   *
   * @param {string} threadID
   * @param {string} userID
   * @returns {Promise<void>}
   */
  async function promoteAdmin(threadID, userID) {
    logger.debug(`Promoting user ${userID} to admin in thread ${threadID}`);

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      admin_id:    String(userID),
      add:         '1',
    });

    const res = await httpClient.post(GROUP_ADMIN_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to promote admin (HTTP ${res.status})`);
    }

    logger.debug(`User ${userID} promoted to admin in thread ${threadID}`);
  }

  /**
   * Demotes a group admin back to a regular participant.
   *
   * @param {string} threadID
   * @param {string} userID
   * @returns {Promise<void>}
   */
  async function demoteAdmin(threadID, userID) {
    logger.debug(`Demoting admin ${userID} in thread ${threadID}`);

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      admin_id:    String(userID),
      add:         '0',
    });

    const res = await httpClient.post(GROUP_ADMIN_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to demote admin (HTTP ${res.status})`);
    }

    logger.debug(`Admin ${userID} demoted in thread ${threadID}`);
  }

  /**
   * Removes the authenticated user from a group thread.
   *
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function leaveGroup(threadID) {
    logger.debug(`Leaving group thread ${threadID}`);

    const body = buildFormBody(session, {
      thread_fbid: threadID,
      uid:         session.data.userID,
    });

    const res = await httpClient.post(GROUP_LEAVE_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to leave group (HTTP ${res.status})`);
    }

    logger.info(`Left group thread ${threadID}`);
  }

  /**
   * Removes the authenticated user's own reaction from a message.
   *
   * @param {string} messageID
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function removeReaction(messageID, threadID) {
    logger.debug(`Removing reaction from message ${messageID} in thread ${threadID}`);
    return reactToMessage(messageID, threadID, '');
  }


  /**
   * Fetches the authenticated user's group conversations only.
   *
   * Group threads are identified by `thread_type === 'GROUP'` in the inbox.
   * The full inbox is fetched (up to `limit` threads) and then filtered
   * client-side so the result set contains exclusively group threads.
   *
   * @param {object} [options={}]
   * @param {number} [options.limit=20]  - Maximum number of group threads to return.
   * @param {number} [options.fetchSize=100] - How many raw inbox threads to scan
   *   per request when looking for groups.  Increase if your inbox has many 1:1
   *   threads before reaching group threads.
   * @returns {Promise<ThreadListItem[]>}
   */
  async function fetchGroupList({ limit = 20, fetchSize = 100 } = {}) {
    logger.debug(`Fetching group list (limit ${limit})`);

    const all = await fetchThreadPage({
      limit:                   fetchSize,
      before:                  null,
      tags:                    ['INBOX'],
      includeDeliveryReceipts: true,
      includeSeqID:            false,
    });

    return all.filter((t) => t.isGroup).slice(0, limit);
  }

  /**
   * Archives a conversation thread, removing it from the main inbox view.
   *
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function archiveConversation(threadID) {
    logger.debug(`Archiving thread ${threadID}`);

    const body = buildFormBody(session, {
      [`ids[${threadID}]`]: 'true',
    });

    const res = await httpClient.post(ARCHIVE_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to archive conversation (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} archived`);
  }

  /**
   * Unarchives a previously archived conversation thread, restoring it to
   * the main inbox.
   *
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function unarchiveConversation(threadID) {
    logger.debug(`Unarchiving thread ${threadID}`);

    const body = buildFormBody(session, {
      [`ids[${threadID}]`]: 'false',
    });

    const res = await httpClient.post(ARCHIVE_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to unarchive conversation (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} unarchived`);
  }

  /**
   * Mutes a conversation thread for a given duration.
   *
   * @param {string} threadID
   * @param {number} [muteSeconds=-1]
   *   Duration in seconds.  Pass `-1` to mute indefinitely.
   *   Pass `0` to unmute (equivalent to calling `unmuteConversation`).
   * @returns {Promise<void>}
   */
  async function muteConversation(threadID, muteSeconds = -1) {
    if (typeof muteSeconds !== 'number') {
      throw new TypeError('muteConversation: muteSeconds must be a number');
    }

    logger.debug(
      `Muting thread ${threadID} for ` +
      `${muteSeconds === -1 ? 'indefinitely' : `${muteSeconds}s`}`
    );

    const body = buildFormBody(session, {
      thread_fbid:  threadID,
      mute_settings: String(muteSeconds),
    });

    const res = await httpClient.post(MUTE_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Failed to mute conversation (HTTP ${res.status})`);
    }

    logger.debug(`Thread ${threadID} muted`);
  }

  /**
   * Unmutes a previously muted conversation thread.
   *
   * This is a convenience wrapper around `muteConversation(threadID, 0)`.
   *
   * @param {string} threadID
   * @returns {Promise<void>}
   */
  async function unmuteConversation(threadID) {
    logger.debug(`Unmuting thread ${threadID}`);
    return muteConversation(threadID, 0);
  }

  /**
   * Fetches conversations that currently have unread messages.
   *
   * Scans the inbox (up to `fetchSize` threads) and returns only those where
   * `unreadCount > 0`, up to `limit` results.
   *
   * @param {object} [options={}]
   * @param {number} [options.limit=20]      - Maximum unread threads to return.
   * @param {number} [options.fetchSize=100] - Raw inbox page size to scan.
   * @returns {Promise<ThreadListItem[]>}
   */
  async function fetchUnreadConversations({ limit = 20, fetchSize = 100 } = {}) {
    logger.debug(`Fetching unread conversations (limit ${limit})`);

    const all = await fetchThreadPage({
      limit:                   fetchSize,
      before:                  null,
      tags:                    ['INBOX'],
      includeDeliveryReceipts: true,
      includeSeqID:            false,
    });

    return all.filter((t) => t.unreadCount > 0).slice(0, limit);
  }

  /**
   * Fetches the most recently active conversations, sorted by last message
   * timestamp descending (newest activity first).
   *
   * @param {object} [options={}]
   * @param {number} [options.limit=20] - Maximum threads to return.
   * @returns {Promise<ThreadListItem[]>}
   */
  async function fetchRecentConversations({ limit = 20 } = {}) {
    logger.debug(`Fetching recent conversations (limit ${limit})`);

    const threads = await fetchThreadPage({
      limit,
      before:                  null,
      tags:                    ['INBOX'],
      includeDeliveryReceipts: true,
      includeSeqID:            false,
    });

    return threads
      .slice()
      .sort((a, b) => b.lastTimestamp - a.lastTimestamp)
      .slice(0, limit);
  }

  /**
   * Searches Messenger threads (conversations) by name or participant name.
   *
   * Uses Facebook's thread search endpoint which matches group names and
   * participant names, returning a list of matching threads.
   *
   * @param {string} query            - Search term.
   * @param {object} [options={}]
   * @param {number} [options.limit=20] - Maximum results.
   * @returns {Promise<ThreadSearchResult[]>}
   *
   * @typedef {object} ThreadSearchResult
   * @property {string}   threadID
   * @property {string}   name
   * @property {boolean}  isGroup
   * @property {string[]} participantIDs
   * @property {string}   imageSrc
   * @property {string}   lastMessage
   * @property {number}   lastTimestamp
   * @property {number}   unreadCount
   */
  async function searchThreads(query, { limit = 20 } = {}) {
    if (!query || typeof query !== 'string' || query.trim() === '') {
      throw new TypeError('searchThreads: query must be a non-empty string');
    }

    logger.debug(`Searching threads with query: "${query}"`);

    const body = buildFormBody(session, {
      query:  query.trim(),
      limit:  String(limit),
      offset: '0',
    });

    const res = await httpClient.post(THREAD_SEARCH_URL, body, {
      headers: JSON_HEADERS,
    });

    if (res.status >= 400) {
      throw new Error(`Thread search failed (HTTP ${res.status})`);
    }

    const parsed  = parseFBResponse(res.data);
    const payload = parsed?.payload ?? {};

    // The endpoint may return results under several key names
    const rawThreads =
      payload.threads    ??
      payload.results    ??
      payload.items      ??
      [];

    return (Array.isArray(rawThreads) ? rawThreads : Object.values(rawThreads))
      .slice(0, limit)
      .map((t) => {
        // Normalise participants
        const participantIDs = (
          t.participants         ??
          t.all_participants     ??
          []
        ).map((p) =>
          typeof p === 'object'
            ? p.fbid ?? p.id ?? p.messaging_actor?.id ?? ''
            : String(p)
        ).filter(Boolean);

        return {
          threadID:      String(t.thread_fbid ?? t.threadID ?? t.id ?? ''),
          name:          t.name ?? t.thread_name ?? '',
          isGroup:       t.thread_type === 'GROUP' || Boolean(t.is_group),
          participantIDs,
          imageSrc:      t.image?.src ?? t.image?.uri ?? '',
          lastMessage:   t.snippet ?? t.last_message?.text ?? '',
          lastTimestamp: Number(t.timestamp ?? t.last_action_timestamp ?? 0),
          unreadCount:   Number(t.unread_count ?? 0),
        };
      })
      .filter((t) => t.threadID !== '');
  }

  /**
   * Facebook Groups administration (posts, comments, reactions, membership,
   * group settings) through the web GraphQL surface.
   *
   * @type {ReturnType<typeof createGroupsAPI>}
   */
  const groups = createGroupsAPI({ session, httpClient, logger });

  /**
   * Pages capability object. Facebook Page management is not reachable through
   * the web GraphQL surface this library drives; see src/pages.js.
   */
  const pages = createPagesAPI();

  /**
   * Stories capability object. The story composer/viewer doc IDs are not
   * verified in this project; see src/stories.js.
   */
  const stories = createStoriesAPI();

  /**
   * Universal media pipeline bound to this session. Detects formats from file
   * signatures, validates size/structure, and streams uploads with retries.
   *
   * Built lazily so a client that never touches media creates no temp
   * directory and registers no process hooks. A minimal logger without
   * `child()` is accepted for backward compatibility.
   *
   * @returns {ReturnType<typeof createMediaPipeline>}
   */
  function getMedia() {
    if (!mediaPipeline) {
      const mediaLogger = typeof logger.child === 'function' ? logger.child('Media') : logger;
      mediaPipeline = createMediaPipeline({ session, httpClient, logger: mediaLogger });
    }
    return mediaPipeline;
  }

  /** @type {ReturnType<typeof createMediaPipeline>|null} */
  let mediaPipeline = null;

  /**
   * Uploads media without sending a message. Every file is validated first and
   * an attachment is only returned when Facebook confirms it with an ID.
   *
   * @param {Array<string|Buffer|import('stream').Readable|object>} sources 1–25 files.
   * @param {object} [options={}]
   * @param {string} [options.category]      Force the expected category (image/video/audio/document).
   * @param {string} [options.mimeType]      Declared MIME type when known.
   * @param {string} [options.convert]       Opt-in conversion target format id.
   * @param {Function} [options.onProgress]  Progress callback ({ uploaded, total, percent }).
   * @returns {Promise<object[]>} Uploaded attachment descriptors.
   */
  async function uploadMedia(sources, options = {}) {
    const list = Array.isArray(sources) ? sources : [sources];
    const media = getMedia();
    const prepared = await media.prepareMany(list, {
      category: options.category,
      mimeType: options.mimeType,
      convert: options.convert,
      allowMimeMismatch: options.allowMimeMismatch,
      ffmpegPath: options.ffmpegPath,
    });
    try {
      const result = await media.uploadMany(prepared, { onProgress: options.onProgress });
      if (result.failed) {
        const error = result.failed.error;
        if (error && result.uploaded.length > 0) {
          error.partialUploads = result.uploaded;
        }
        throw error;
      }
      return result.uploaded;
    } finally {
      await Promise.all(prepared.map((item) => item.cleanup().catch(() => {})));
    }
  }

  /**
   * Sends one or more media files to a thread through the universal pipeline.
   *
   * Unlike `sendAttachments`, this validates every file before uploading,
   * streams it (no full-file buffering), retries transient upload failures, and
   * fails — rather than returning `{ messageID: null }` — when Facebook does not
   * confirm the message.
   *
   * @param {string} threadID
   * @param {Array<string|Buffer|import('stream').Readable|object>} sources 1–25 files.
   * @param {object} [options={}]
   * @param {string} [options.caption='']
   * @param {string} [options.category]
   * @param {string} [options.mimeType]
   * @param {string} [options.convert]
   * @param {Function} [options.onProgress]
   * @returns {Promise<{ messageID: string, attachments: object[], warnings: string[] }>}
   */
  async function sendMedia(threadID, sources, options = {}) {
    if (typeof threadID !== 'string' || threadID.trim() === '') {
      throw new MediaValidationError('sendMedia: threadID must be a non-empty string', { field: 'threadID', reason: 'MEDIA_INVALID_ARGUMENT' });
    }
    const list = Array.isArray(sources) ? sources : [sources];
    if (list.length === 0) {
      throw new MediaValidationError('sendMedia: provide at least one media file', { field: 'sources', reason: 'MEDIA_NO_SOURCES' });
    }
    const caption = typeof options.caption === 'string' ? options.caption : '';

    const media = getMedia();
    const prepared = await media.prepareMany(list, {
      category: options.category,
      mimeType: options.mimeType,
      convert: options.convert,
      allowMimeMismatch: options.allowMimeMismatch,
      ffmpegPath: options.ffmpegPath,
    });

    const warnings = prepared.flatMap((item) => item.validation.warnings || []);

    try {
      const uploadedResult = await media.uploadMany(prepared, { onProgress: options.onProgress });
      if (uploadedResult.failed) {
        const error = uploadedResult.failed.error;
        if (error && uploadedResult.uploaded.length > 0) error.partialUploads = uploadedResult.uploaded;
        throw error;
      }
      const uploaded = uploadedResult.uploaded;
      if (uploaded.length === 0) {
        throw new UploadError('sendMedia: no attachment was uploaded', { phase: 'confirm' });
      }

      const extra = {
        action_type:    'ma-type:user-generated-message',
        thread_fbid:    threadID,
        body:           caption,
        has_attachment: 'true',
        message_id:     generateOfflineThreadingID(),
        client:         'mercury',
        timestamp:      String(Date.now()),
      };

      const counters = { image: 0, video: 0, audio: 0, file: 0 };
      for (const attachment of uploaded) {
        const type = attachment.attachmentType;
        const index = counters[type] ?? counters.file;
        counters[type] = index + 1;
        const field = type === 'image' ? 'image_ids'
          : type === 'video' ? 'video_ids'
            : type === 'audio' ? 'audio_ids'
              : 'file_ids';
        extra[`${field}[${index}]`] = attachment.attachmentID;
      }

      const body = buildFormBody(session, extra);
      const res = await httpClient.post(MESSENGER_SEND, body, { headers: JSON_HEADERS });

      const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      const match = text.match(/"message_id"\s*:\s*"([^"]+)"/);
      const messageID = match ? match[1] : null;

      if (!messageID) {
        const reason = res.status >= 400
          ? `Facebook rejected the message (HTTP ${res.status})`
          : 'Facebook accepted the upload but returned no message ID';
        throw new UploadError(`sendMedia: ${reason}`, { statusCode: res.status, phase: 'confirm' });
      }

      logger.debug(`sendMedia: ${uploaded.length} attachment(s) sent. Message ID: ${messageID}`);
      return { messageID, attachments: uploaded, warnings };
    } finally {
      await Promise.all(prepared.map((item) => item.cleanup().catch(() => {})));
    }
  }

  /**
   * Sends a sticker by its Facebook sticker ID. Stickers are sent by ID — there
   * is no file upload involved, so nothing is validated beyond the argument.
   *
   * @param {string} threadID
   * @param {string|number} stickerID
   * @returns {Promise<{ messageID: string|null }>}
   */
  async function sendSticker(threadID, stickerID) {
    if (typeof threadID !== 'string' || threadID.trim() === '') {
      throw new MediaValidationError('sendSticker: threadID must be a non-empty string', { field: 'threadID', reason: 'MEDIA_INVALID_ARGUMENT' });
    }
    const id = String(stickerID ?? '').trim();
    if (!/^\d{6,}$/.test(id)) {
      throw new MediaValidationError('sendSticker: stickerID must be a numeric Facebook sticker ID', { field: 'stickerID', reason: 'MEDIA_INVALID_ARGUMENT' });
    }

    const body = buildFormBody(session, {
      action_type:    'ma-type:user-generated-message',
      thread_fbid:    threadID,
      sticker_id:     id,
      has_attachment: 'true',
      message_id:     generateOfflineThreadingID(),
      client:         'mercury',
      timestamp:      String(Date.now()),
    });

    const res = await httpClient.post(MESSENGER_SEND, body, { headers: JSON_HEADERS });
    const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
    const match = text.match(/"message_id"\s*:\s*"([^"]+)"/);
    if (!match && res.status >= 400) {
      throw new UploadError(`sendSticker: Facebook rejected the message (HTTP ${res.status})`, { statusCode: res.status, phase: 'request' });
    }
    return { messageID: match ? match[1] : null };
  }


  /**
   * Edits a message this account already sent.
   *
   * Facebook edits through the LightSpeed queue (`label: "742"`), so this needs
   * an active MQTT connection (`listen()`). The call resolves only when
   * Facebook acknowledges the edit task; silence is a `DeliveryError`, never a
   * silent success.
   *
   * @param {string} text
   * @param {string} messageID
   * @returns {Promise<{ messageID: string, text: string, acknowledged: boolean }>}
   */
  async function editMessage(text, messageID) {
    if (typeof text !== 'string' || text.trim() === '') {
      throw new ValidationError('editMessage: text must be a non-empty string', { field: 'text' });
    }
    if (typeof messageID !== 'string' || messageID.trim() === '') {
      throw new ValidationError('editMessage: messageID must be a non-empty string', { field: 'messageID' });
    }
    if (!lightspeed) {
      throw new DeliveryError('editMessage requires an MQTT connection; call listen() first', {
        transport: 'lightspeed',
        reason: 'not-connected',
      });
    }
    const result = await lightspeed.editMessage({ messageID: messageID.trim(), text });
    logger.debug(`Message ${messageID} edit acknowledged`);
    return { messageID: result.messageID, text: result.text, acknowledged: result.acknowledged };
  }

  /**
   * Updates the logged-in account's profile bio.
   *
   * Sends `ProfileCometSetBioMutation` and then reads the profile back. A
   * mismatch is reported as `verified: false` rather than a silent success,
   * because Facebook's profile read may lag or expose an empty bio.
   *
   * @param {string} bio  Up to 101 characters; an empty string clears the bio.
   * @returns {Promise<{ bio: string, confirmed: boolean, verified: boolean, currentBio: string|null }>}
   */
  async function setBio(bio) {
    const result = await groups.setBio(bio);
    const actorID = session.data && session.data.userID ? String(session.data.userID) : null;

    let currentBio = null;
    try {
      const profile = await fetchUserProfile(actorID);
      currentBio = typeof profile.bio === 'string' ? profile.bio : null;
    } catch (err) {
      logger.warn(`setBio: read-back failed (${err.message}); the update is unverified`);
    }

    return {
      bio: result.bio,
      confirmed: result.confirmed,
      verified: currentBio === result.bio,
      currentBio,
    };
  }

  /**
   * Reacts to any Facebook post (profile or group) by post ID.
   *
   * @param {string} postID
   * @param {string|number} reaction  Name (`LIKE`, `LOVE`, `CARE`, `HAHA`, `WOW`, `SAD`, `ANGRY`) or Facebook's numeric code; `null`/`0` removes the reaction.
   * @returns {Promise<{ postID: string, reaction: string|null, confirmed: boolean }>}
   */
  async function setPostReaction(postID, reaction) {
    const id = String(postID == null ? '' : postID).trim();
    if (!/^\d{5,}$/.test(id)) {
      throw new ValidationError('setPostReaction: postID must be a numeric Facebook post ID', { field: 'postID' });
    }
    // groups.react owns the reaction-ID table and the CometUFIFeedbackReactMutation
    // payload, and accepts `null` to remove the reaction.
    return groups.react(id, reaction);
  }

  /**
   * Publishes a post, returning the URL Facebook reports for it.
   *
   * - With `groupID`, the group composer payload is used (the one this library
   *   already uses for `groups.createPost`, live-verified in reference clients).
   * - Without `groupID` the post targets the logged-in account's timeline. That
   *   composer payload is sent to the same mutation and is **unverified** against
   *   live Facebook in this project; if Facebook returns no story the call
   *   throws instead of claiming a post exists.
   *
   * Photo attachments need the composer's photo upload flow, which this library
   * has not verified, so they are rejected instead of silently dropped.
   *
   * @param {object} input
   * @param {string} [input.body='']
   * @param {string} [input.url]             Public link; appended to the text (a link card is not guaranteed).
   * @param {number} [input.baseState=1]     1 public, 2 friends, 3 only me.
   * @param {string} [input.groupID]         Post to this group instead of the timeline.
   * @param {Array|import('stream').Readable} [input.attachment]
   * @returns {Promise<string>} URL of the created post.
   */
  async function createPost(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ValidationError('createPost: input must be an object', { field: 'input' });
    }
    const attachments = input.attachment == null
      ? []
      : (Array.isArray(input.attachment) ? input.attachment : [input.attachment]);
    if (attachments.length > 0) {
      throw new NotSupportedError('createPost with photo attachments', {
        reason: 'The composer photo upload flow is not verified in this library; post text only, or post the photo through Messenger.',
      });
    }

    const body = typeof input.body === 'string' ? input.body.trim() : '';
    const url = typeof input.url === 'string' ? input.url.trim() : '';
    const baseState = input.baseState == null ? 1 : Number(input.baseState);
    if (![1, 2, 3].includes(baseState)) {
      throw new ValidationError('createPost: baseState must be 1 (public), 2 (friends) or 3 (only me)', { field: 'baseState' });
    }
    const text = url ? (body ? `${body}\n${url}` : url) : body;
    if (text === '') {
      throw new ValidationError('createPost: a body or url is required', { field: 'body' });
    }
    const actorID = session.data && session.data.userID ? String(session.data.userID) : null;
    if (!actorID) {
      throw new ValidationError('createPost requires a session with a user ID', { field: 'session' });
    }

    const groupID = input.groupID == null ? null : String(input.groupID).trim();
    if (groupID) {
      if (!/^\d{5,}$/.test(groupID)) {
        throw new ValidationError('createPost: groupID must be numeric', { field: 'groupID' });
      }
      const result = await groups.createPost(groupID, text);
      if (!result.url) {
        throw new DeliveryError(
          'createPost: Facebook returned no post URL, so the group post is not confirmed',
          { transport: 'graphql', reason: 'unconfirmed-post' },
        );
      }
      return result.url;
    }

    const result = await groups.createTimelinePost(text, { baseState });
    if (!result.url) {
      throw new DeliveryError(
        'createPost: Facebook returned no post URL, so the timeline post is not confirmed',
        { transport: 'graphql', reason: 'unconfirmed-post' },
      );
    }
    return result.url;
  }

  /**
   * Looks a user up by name or username and returns the first ID.
   *
   * @param {string} query
   * @returns {Promise<string|null>}
   */
  async function getUserID(query) {
    if (typeof query !== 'string' || query.trim() === '') {
      throw new ValidationError('getUserID: query must be a non-empty string', { field: 'query' });
    }
    const results = await searchUsers(query.trim(), { limit: 5 });
    const match = results.find((entry) => /^\d{5,}$/.test(String(entry.id)));
    return match ? String(match.id) : null;
  }

  /**
   * @typedef {object} MessengerAPI
   * @property {function} sendMessage
   * @property {function} replyMessage
   * @property {function} reactToMessage
   * @property {function} removeReaction
   * @property {function} unsendMessage
   * @property {function} fetchUserInfo
   * @property {function} fetchThreadInfo
   * @property {function} markAsRead
   * @property {function} markAsUnread
   * @property {function} startTyping
   * @property {function} stopTyping
   * @property {function} fetchThreadList
   * @property {function} fetchUserProfile
   * @property {function} searchUsers
   * @property {function} fetchFriendList
   * @property {function} createGroup
   * @property {function} addMembers
   * @property {function} removeMember
   * @property {function} renameGroup
   * @property {function} changeGroupEmoji
   * @property {function} changeGroupPhoto
   * @property {function} fetchThreadParticipants
   * @property {function} sendImage
   * @property {function} sendAttachments
   * @property {function} searchMessages
   * @property {function} fetchMessageHistory
   * @property {function} forwardMessage
   * @property {function} quoteReply
   * @property {function} sendVoiceMessage
   * @property {function} sendDocument
   * @property {function} downloadAttachments
   * @property {function} fetchSharedMedia
   * @property {function} changeNickname
   * @property {function} promoteAdmin
   * @property {function} demoteAdmin
   * @property {function} leaveGroup
   * @property {function} fetchGroupList
   * @property {function} archiveConversation
   * @property {function} unarchiveConversation
   * @property {function} muteConversation
   * @property {function} unmuteConversation
   * @property {function} fetchUnreadConversations
   * @property {function} fetchRecentConversations
   * @property {function} searchThreads
   * @property {function} uploadMedia
   * @property {function} sendMedia
   * @property {function} sendSticker
   * @property {object}   media   Universal media pipeline (detect/validate/prepare/upload/convert/capabilities)
   * @property {object}   groups  Groups administration API
   * @property {object}   pages   Pages capability object (page management is not supported)
   * @property {object}   stories Stories capability object (story publishing is not supported)
   */
  const api = {
    fetchSyncSequenceId,
    sendMessage,
    replyMessage,
    reactToMessage,
    removeReaction,
    unsendMessage,
    fetchUserInfo,
    fetchThreadInfo,
    markAsRead,
    markAsUnread,
    startTyping,
    stopTyping,
    fetchThreadList,
    fetchUserProfile,
    searchUsers,
    fetchFriendList,
    createGroup,
    addMembers,
    removeMember,
    renameGroup,
    changeGroupEmoji,
    changeGroupPhoto,
    fetchThreadParticipants,
    sendImage,
    sendAttachments,
    searchMessages,
    fetchMessageHistory,
    forwardMessage,
    quoteReply,
    sendVoiceMessage,
    sendDocument,
    downloadAttachments,
    fetchSharedMedia,
    changeNickname,
    promoteAdmin,
    demoteAdmin,
    leaveGroup,
    fetchGroupList,
    archiveConversation,
    unarchiveConversation,
    muteConversation,
    unmuteConversation,
    fetchUnreadConversations,
    fetchRecentConversations,
    searchThreads,
    uploadMedia,
    sendMedia,
    sendSticker,
    editMessage,
    setBio,
    setPostReaction,
    createPost,
    getUserID,
    groups,
    pages,
    stories,
  };

  // `media` is a lazily-built pipeline, so it is attached as a non-enumerable
  // getter: spreading or wrapping the API (see plugins.wrapAPI) must not force
  // the pipeline — and its temp directory — into existence. src/index.js
  // re-exposes it as an enumerable getter on the client.
  Object.defineProperty(api, 'media', {
    get: getMedia,
    enumerable: false,
    configurable: true,
  });

  /**
   * Releases the media pipeline's temporary files if (and only if) it was ever
   * used. Safe to call at shutdown; it never creates the pipeline.
   *
   * @returns {Promise<void>}
   */
  Object.defineProperty(api, 'disposeMedia', {
    value: async () => {
      if (!mediaPipeline) return;
      await mediaPipeline.cleanup();
    },
    enumerable: false,
    configurable: true,
  });

  return api;
}

module.exports = { createAPI };