/**
 * Kaisha FCA — Facebook Messenger Library
 * Complete TypeScript declarations.
 *
 * @author Aldwin Padronia
 * @version 1.2.0
 * @license MIT
 */

import type { Readable } from 'stream';

// ─── Errors ───────────────────────────────────────────────────────────────────

export class KaishaError          extends Error { name: string; }
export class AuthenticationError  extends KaishaError { name: 'AuthenticationError'; }
export class NetworkError         extends KaishaError { name: 'NetworkError'; statusCode?: number; }
export class ConnectionError      extends KaishaError { name: 'ConnectionError'; }
export class SessionError         extends KaishaError { name: 'SessionError'; }
export class PluginError          extends KaishaError { name: 'PluginError'; pluginName?: string; }
export class ConfigurationError   extends KaishaError { name: 'ConfigurationError'; }
export class AttachmentError      extends KaishaError { name: 'AttachmentError'; }

// ─── Configuration ────────────────────────────────────────────────────────────

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface HealthConfig {
  enabled?:             boolean;
  intervalMs?:          number;
  timeoutMs?:           number;
  degradedThreshold?:   number;
  unhealthyThreshold?:  number;
  autoRecover?:         boolean;
  recoverAfterFails?:   number;
}

export interface KaishaConfig {
  logLevel?:             LogLevel;
  timeout?:              number;
  maxRetries?:           number;
  retryDelay?:           number;
  maxReconnectAttempts?: number;
  reconnectBaseDelay?:   number;
  userAgent?:            string;
  autoRead?:             boolean;
  autoSeen?:             boolean;
  e2eeEnabled?:          boolean;
  e2eeDevicePath?:       string;
  health?:               HealthConfig;
  /** Opt-in automation system settings (see `AutomationOptions`). */
  automation?:           AutomationOptions;
}

// ─── Credentials ─────────────────────────────────────────────────────────────

export interface AppStateCookie {
  name:     string;
  value:    string;
  domain?:  string;
  path?:    string;
  secure?:  boolean;
  [key: string]: unknown;
}

export type KaishaCredentials =
  | { type: 'email';    email: string; password: string }
  | { type: 'appstate'; appstate: AppStateCookie[] };

// ─── Session ──────────────────────────────────────────────────────────────────

export interface SessionData {
  cookies:   Record<string, string>;
  userID:    string;
  clientID:  string;
  dtsg:      string;
  fbDtsgAg:  string;
  siteData:  string;
  createdAt: number;
}

export interface Session {
  readonly data: SessionData;
  getCookie(name: string): string | undefined;
  mergeCookies(cookies: Record<string, string>): void;
  toJSON(): SessionData;
  isValid(): boolean;
  save(filePath: string): void;
}

export function createSession(initial?: Partial<SessionData>): Session;
export function loadFromAppState(appstate: AppStateCookie[]): Session;

// ─── Logger ───────────────────────────────────────────────────────────────────

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  child(namespace: string): Logger;
}

export function createLogger(options?: { namespace?: string; level?: LogLevel }): Logger;

// ─── Events ───────────────────────────────────────────────────────────────────

export type KaishaEvent =
  | 'message'          | 'message:unsend'    | 'message:react' | 'message:reply'
  | 'connected'        | 'disconnected'      | 'reconnecting'  | 'error'          | 'ready'
  | 'message:edit'     | 'e2ee:connected'    | 'e2ee:error'
  | 'typing'           | 'message:seen'
  | 'participant:join' | 'participant:leave'
  | 'admin:promote'    | 'admin:demote'
  | 'group:name'       | 'group:photo'       | 'group:emoji'
  | 'poll'             | 'presence'
  | 'reply'            | 'unsend'            | 'seen'
  | 'thread:update'    | 'nickname:change'   | 'emoji:change'  | 'theme:change'
  | 'user:added'       | 'user:removed'
  | 'approval:mode'    | 'approval:request'
  | 'call';

export interface MessageEvent {
  type:             'message';
  messageID:        string;
  threadID:         string;
  senderID:         string;
  body:             string;
  timestamp:        number;
  isGroup:          boolean;
  attachments:      unknown[];
  replyToMessageID: string | null;
  isE2EE?: boolean;
}
export interface ReactionEvent {
  type: 'message:react';
  messageID: string; threadID: string; senderID: string;
  reaction: string; action: 'ADD_REACTION' | 'REMOVE_REACTION';
}
export interface MessageEditEvent {
  type: 'message:edit'; messageID: string; threadID: string; senderID: string;
  body: string; previousBody: string | null; timestamp: number | null; isGroup: boolean;
}
export interface E2EESignedPreKeyState {
  /** Signed prekey this device currently encrypts with. */
  currentId: number | null;
  /** Creation time of the current signed prekey (ms), null when unknown. */
  createdAt: number | null;
  ageMs: number | null;
  /** Every signed prekey still held locally (older IDs remain decryptable). */
  availableIds: number[];
  /** ID the server acknowledged for the *current* key; null means unacknowledged. */
  serverAcknowledgedId: number | null;
  serverAcknowledgedAt: number | null;
  needsUpload: boolean;
}
/** One-time prekey pool as the server reports it. */
export interface E2EEPreKeyPool {
  /** null when the server count could not be read; never a stand-in for "empty". */
  healthy: boolean | null;
  count: number | null;
  verified: boolean;
  /** How many times the count was read before the verdict was reported. */
  observedAttempts?: number;
  errorCode?: string | null;
}
export interface E2EEPreKeySyncState {
  /**
   * True only when the signed prekey this device publishes is acknowledged
   * server-side. The one-time pool is reported separately in `pool`.
   */
  synchronized: boolean;
  at: number;
  attempts: number;
  action: 'none' | 'replenish' | 'upload-signed-prekey' | 'rotate-and-upload' | 'failed';
  /** One-time prekeys sent by this synchronization step. */
  uploaded?: number;
  signedPreKeyId?: number | null;
  serverAcknowledgedSignedPreKeyId?: number | null;
  serverPreKeyCount?: number | null;
  serverCountVerified?: boolean;
  /** false only when the server count was read and is below the minimum. */
  prekeyPoolHealthy?: boolean | null;
  pool?: E2EEPreKeyPool | null;
  error: { code: string; message?: string } | null;
}
export interface E2EEConnectionInfo {
  userId: string;
  deviceId: number;
  connected?: boolean;
  /** True only when the initial prekey synchronization received its acknowledgment. */
  prekeySynchronized?: boolean;
  prekeySync?: E2EEPreKeySyncState | null;
  /** One-time pool state; null when the server count could not be read. */
  prekeyPoolHealthy?: boolean | null;
  prekeyPool?: E2EEPreKeyPool | null;
  signedPreKeyId?: number | null;
  serverAcknowledgedSignedPreKeyId?: number | null;
}
export interface E2EEStatus {
  connected: boolean;
  deviceRegistered: boolean;
  deviceId: number | null;
  userId: string | null;
  signedPreKey: E2EESignedPreKeyState | null;
  serverAcknowledgedSignedPreKeyId: number | null;
  /** null until verifyServerSignedPreKey() proves what the server serves. */
  serverSignedPreKeyVerified: boolean | null;
  prekeySynchronized: boolean;
  prekeySync: E2EEPreKeySyncState | null;
  serverPreKeyCount: number | null;
  prekeyPool: E2EEPreKeyPool | null;
  prekeyPoolHealthy: boolean | null;
  stats: {
    decrypted: number;
    decryptFailures: number;
    retryReceiptsSent: number;
    prekeySyncs: number;
    prekeyUploads: number;
  };
  lastError: { code: string; message: string; at: number } | null;
}
export interface UnsendEvent   { type: 'message:unsend'; messageID: string; threadID: string; senderID: string; timestamp: number; }
export interface TypingEvent   { type: 'typing';         threadID: string; senderID: string; isTyping: boolean; isGroup: boolean; }
export interface SeenEvent     { type: 'message:seen';   threadID: string; readerID: string; messageID: string; timestamp: number; }
export interface PresenceEvent { type: 'presence';       userID: string; isActive: boolean; lastActive: number; }
export interface ParticipantJoinEvent  { type: 'participant:join';  threadID: string; actorID: string; addedIDs:   string[]; timestamp: number; }
export interface ParticipantLeaveEvent { type: 'participant:leave'; threadID: string; actorID: string; removedIDs: string[]; timestamp: number; }
export interface AdminPromoteEvent  { type: 'admin:promote'; threadID: string; actorID: string; targetID: string; timestamp: number; }
export interface AdminDemoteEvent   { type: 'admin:demote';  threadID: string; actorID: string; targetID: string; timestamp: number; }
export interface GroupNameEvent     { type: 'group:name';    threadID: string; actorID: string; name: string;     timestamp: number; }
export interface GroupPhotoEvent    { type: 'group:photo';   threadID: string; actorID: string; photoURL: string; timestamp: number; }
export interface GroupEmojiEvent    { type: 'group:emoji';   threadID: string; actorID: string; emoji: string;    timestamp: number; }
export interface PollOption { optionID: string; text: string; voterIDs: string[]; }
export interface PollEvent {
  type: 'poll'; threadID: string; actorID: string;
  action: 'create' | 'vote' | 'update'; pollID: string; question: string;
  options: PollOption[]; timestamp: number;
}
export interface NicknameChangeEvent  { type: 'nickname:change';   threadID: string; actorID: string; targetID: string; nickname: string; timestamp: number; }
export interface ThemeChangeEvent     { type: 'theme:change';      threadID: string; actorID: string; theme: string; themeName: string; timestamp: number; }
export interface ApprovalModeEvent    { type: 'approval:mode';     threadID: string; actorID: string; enabled: boolean; timestamp: number; }
export interface ApprovalRequestEvent { type: 'approval:request';  threadID: string; actorID: string; requesterID: string; timestamp: number; }
export interface CallEvent {
  type: 'call'; threadID: string; callID: string; callerID: string;
  callType: 'video' | 'audio'; status: 'started' | 'ended' | 'missed';
  duration: number; timestamp: number;
}
export interface ThreadUpdateEvent {
  type: 'thread:update'; updateType: string;
  threadID: string; actorID: string; timestamp: number; data: unknown;
}

export type KaishaEventPayloadMap = {
  'message':           MessageEvent;
  'message:reply':     MessageEvent;
  'reply':             MessageEvent;
  'message:react':     ReactionEvent;
  'message:edit':      MessageEditEvent;
  'e2ee:connected':    E2EEConnectionInfo;
  'e2ee:error':       Error & { code?: string; nonFatal?: boolean };
  'message:unsend':    UnsendEvent;
  'unsend':            UnsendEvent;
  'message:seen':      SeenEvent;
  'seen':              SeenEvent;
  'typing':            TypingEvent;
  'presence':          PresenceEvent;
  'participant:join':  ParticipantJoinEvent;
  'user:added':        ParticipantJoinEvent;
  'participant:leave': ParticipantLeaveEvent;
  'user:removed':      ParticipantLeaveEvent;
  'admin:promote':     AdminPromoteEvent;
  'admin:demote':      AdminDemoteEvent;
  'group:name':        GroupNameEvent;
  'group:photo':       GroupPhotoEvent;
  'group:emoji':       GroupEmojiEvent;
  'emoji:change':      GroupEmojiEvent;
  'poll':              PollEvent;
  'thread:update':     ThreadUpdateEvent;
  'nickname:change':   NicknameChangeEvent;
  'theme:change':      ThemeChangeEvent;
  'approval:mode':     ApprovalModeEvent;
  'approval:request':  ApprovalRequestEvent;
  'call':              CallEvent;
  'connected':         void;
  'disconnected':      number;
  'reconnecting':      void;
  'error':             Error;
  'ready':             void;
};

export class KaishaEventEmitter {
  on<E extends KaishaEvent>(event: E, listener: (payload: KaishaEventPayloadMap[E]) => void): this;
  once<E extends KaishaEvent>(event: E, listener: (payload: KaishaEventPayloadMap[E]) => void): this;
  off<E extends KaishaEvent>(event: E, listener: (payload: KaishaEventPayloadMap[E]) => void): this;
  emit<E extends KaishaEvent>(event: E, ...args: unknown[]): boolean;
  removeAllListeners(event?: KaishaEvent): this;
  eventNames(): KaishaEvent[];
  listenerCount(event: KaishaEvent): number;
}

// ─── Plugin system ────────────────────────────────────────────────────────────

export interface KaishaPlugin {
  name:      string;
  version?:  string;
  install(client: KaishaClient, options?: Record<string, unknown>): void | Promise<void>;
}

export interface MiddlewareContext {
  method: string;
  args:   unknown[];
  result: unknown;
}

export type MiddlewareFn = (ctx: MiddlewareContext, next: () => Promise<void>) => Promise<void>;

export interface PluginSystem {
  use(plugin: KaishaPlugin, options: Record<string, unknown>, client: KaishaClient): Promise<void>;
  addMiddleware(fn: MiddlewareFn): void;
  wrapAPI<T extends Record<string, unknown>>(api: T): T;
  installedPlugins(): readonly string[];
}

// ─── Health ───────────────────────────────────────────────────────────────────

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy' | 'recovering';

export interface HealthReport {
  readonly status:           HealthStatus;
  readonly isConnected:      boolean;
  readonly consecutiveFails: number;
  readonly totalChecks:      number;
  readonly totalFailures:    number;
  readonly uptimeMs:         number;
  readonly lastCheckAt:      number;
  readonly lastSuccessAt:    number;
}

export interface HealthMonitorInstance {
  start():  void;
  stop():   void;
  report(): HealthReport;
  check():  Promise<HealthReport>;
}

// ─── API data types ───────────────────────────────────────────────────────────

export interface AttachmentSource {
  data:      string | Buffer | Readable;
  filename:  string;
  mimeType?: string;
}

export interface SendResult    { messageID: string | null; }
export interface ForwardResult { threadID: string; messageID: string | null; }
export interface CreateGroupResult { threadID: string; name: string; participantIDs: string[]; }

export interface ThreadListItem {
  threadID:       string;
  name:           string;
  isGroup:        boolean;
  lastMessage:    string;
  lastTimestamp:  number;
  participantIDs: string[];
  unreadCount:    number;
  imageSrc:       string;
  isArchived:     boolean;
  isMuted:        boolean;
}

export interface ThreadSearchResult {
  threadID:       string;
  name:           string;
  isGroup:        boolean;
  participantIDs: string[];
  imageSrc:       string;
  lastMessage:    string;
  lastTimestamp:  number;
  unreadCount:    number;
}

export interface ThreadInfo {
  id:             string;
  name:           string;
  isGroup:        boolean;
  participantIDs: string[];
  imageSrc:       string;
  messageCount:   number;
}

export interface ThreadParticipant {
  id:                string;
  name:              string;
  profilePictureURL: string;
  gender:            string;
  vanity:            string;
  isAdmin:           boolean;
  nickname:          string;
}

export interface UserInfo {
  id:                string;
  name:              string;
  profilePictureURL: string;
  gender:            string;
  vanity:            string;
}

export interface UserProfile extends UserInfo {
  coverPhotoURL: string;
  bio:           string;
  location:      string;
  hometown:      string;
  relationship:  string;
  work:          string[];
  education:     string[];
  website:       string;
}

export interface SearchResult  { id: string; name: string; profilePictureURL: string; vanity: string; type: string; }
export interface FriendEntry   { id: string; name: string; vanity: string; profilePictureURL: string; gender: string; }

export interface NormalisedAttachment {
  id:       string;
  type:     'image' | 'video' | 'audio' | 'file' | 'sticker' | 'unknown';
  url:      string;
  filename: string;
  filesize: number;
  width:    number;
  height:   number;
  duration: number;
  mimeType: string;
}

export interface HistoryMessage {
  messageID:        string;
  threadID:         string;
  senderID:         string;
  body:             string;
  timestamp:        number;
  isUnsent:         boolean;
  attachments:      NormalisedAttachment[];
  reactions:        unknown[];
  replyToMessageID: string | null;
}

export interface MessageSearchResult {
  messageID:   string;
  threadID:    string;
  senderID:    string;
  senderName:  string;
  body:        string;
  timestamp:   number;
  attachments: NormalisedAttachment[];
}

export interface MessageHistoryPage { messages: HistoryMessage[];      hasMore: boolean; nextBefore: number | null; }
export interface SharedMediaPage    { items:    NormalisedAttachment[]; hasMore: boolean; total:      number; }
export interface DownloadResult     { filename: string; mimeType: string; size: number; savedTo?: string; buffer?: Buffer; }
export interface DownloadItem       { url: string; filename?: string; }

// ─── MessengerAPI ─────────────────────────────────────────────────────────────


// ─── Universal media ──────────────────────────────────────────────────────────

/**
 * Anything the media pipeline accepts: a local path, an http(s) URL, a Buffer,
 * a readable stream, or an object carrying one of those plus metadata.
 */
export type MediaSource =
  | string
  | Buffer
  | import('stream').Readable
  | {
      path?: string;
      url?: string;
      buffer?: Buffer;
      stream?: import('stream').Readable;
      data?: Buffer | import('stream').Readable;
      filename?: string;
      mimeType?: string;
    };

export type MediaCategory = 'image' | 'video' | 'audio' | 'document' | 'archive' | 'text';

export interface MediaDimensions { width: number | null; height: number | null; }

export interface MediaValidationResult {
  format: string;
  mimeType: string;
  category: MediaCategory;
  size: number;
  filename: string | null;
  complete: boolean;
  warnings: string[];
  image?: MediaDimensions & { animated?: boolean; frames?: number; hasAlpha?: boolean };
  video?: MediaDimensions & { durationMs?: number | null; videoCodec?: string | null; audioCodec?: string | null; tracks?: number };
  audio?: { durationMs?: number | null; sampleRate?: number | null; channels?: number | null };
}

export interface MediaProgressEvent {
  filename: string;
  uploaded: number;
  total: number;
  percent: number;
}

export interface PreparedMedia {
  readonly filename: string;
  readonly size: number;
  readonly validation: MediaValidationResult;
  readonly pointer: { path: string | null; buffer: Buffer | null; size: number };
  cleanup(): Promise<void>;
}

export interface UploadedAttachment {
  attachmentID: string;
  attachmentType: 'image' | 'video' | 'audio' | 'file';
  mimeType: string | null;
  filename: string;
  size: number;
  attempts: number;
}

export interface SendMediaOptions {
  caption?: string;
  category?: MediaCategory;
  mimeType?: string;
  /** Opt-in conversion target format id (e.g. `'jpeg'`); never automatic. */
  convert?: string;
  allowMimeMismatch?: boolean;
  onProgress?: (event: MediaProgressEvent) => void;
}

export interface UploadMediaOptions extends SendMediaOptions {}

export interface SendMediaResult {
  /** Present only when Facebook confirmed the message; otherwise the call throws. */
  messageID: string;
  attachments: UploadedAttachment[];
  warnings: string[];
}

export interface MediaFormatInfo {
  format: string;
  mime: string;
  category: MediaCategory;
  extensions: string[];
}

export interface MediaCapabilities {
  project: string;
  formats: MediaFormatInfo[];
  extensionsByCategory: Record<string, string[]>;
  limits: {
    maxBytes: Record<string, number>;
    maxAttachmentsPerMessage: number;
    maxDimension: number;
    maxPixels: number;
  };
  conversion: { available: boolean; tool: string | null; targets: string[] };
  rendering: Record<string, { inline: string[]; unverified: string[] } | string>;
}

export interface MediaPipeline {
  detect(source: MediaSource, options?: { filename?: string }): Promise<{ format: string | null; mimeType: string | null; category: MediaCategory | null; candidates: string[]; complete: boolean }>;
  matchesDeclaredType(detected: { format: string | null; mimeType: string | null; candidates: string[] }, declared: string): { matches: boolean; reason?: string };
  validate(source: MediaSource, options?: { filename?: string; mimeType?: string; category?: MediaCategory; allowMimeMismatch?: boolean }): Promise<MediaValidationResult>;
  prepare(source: MediaSource, options?: SendMediaOptions): Promise<PreparedMedia>;
  prepareMany(sources: MediaSource[], options?: SendMediaOptions): Promise<PreparedMedia[]>;
  upload(media: PreparedMedia, options?: { onProgress?: (event: MediaProgressEvent) => void }): Promise<UploadedAttachment>;
  uploadMany(media: PreparedMedia[], options?: { onProgress?: (event: MediaProgressEvent) => void }): Promise<{ uploaded: UploadedAttachment[]; failed: { filename: string; error: Error } | null }>;
  convert(source: MediaSource, options: { to: string; ffmpegPath?: string }): Promise<{ buffer: Buffer; from: string; to: string; mimeType: string }>;
  capabilities(): MediaCapabilities;
  cleanup(): Promise<void>;
}

// ─── Groups ───────────────────────────────────────────────────────────────────

export interface GroupInfo {
  groupID: string;
  name: string | null;
  url: string | null;
  description: string | null;
  privacy: string | null;
  privacyDescription: string | null;
  discoverability: string | null;
  discoverabilityDescription: string | null;
  memberCount: number | null;
  memberCountText: string | null;
  memberCountSource: 'graphql' | 'about-page' | null;
  isMember: boolean;
  viewerJoinState: string | null;
  isAdmin: boolean;
  subscribeStatus: string | null;
  isPinned: boolean;
}

export interface GroupPermissions {
  isAdmin: boolean | null;
  isMember: boolean | null;
  viewerJoinState: string | null;
  /** Always null: Facebook's web payload exposes no moderator flag. */
  isModerator: null;
  checkedAt: number;
}

export interface GroupPost {
  postID: string | null;
  groupID: string | null;
  authorID: string | null;
  authorName: string | null;
  body: string;
  timestamp: number | null;
  url: string | null;
  reactionCount: number | null;
  commentCount: number | null;
  shareCount: number | null;
  isPinned: boolean;
}

export interface GroupComment {
  commentID: string;
  postID: string;
  authorID: string | null;
  authorName: string | null;
  body: string;
  timestamp: number | null;
  reactionCount: number | null;
  replyCount: number | null;
  isReply: boolean;
}

export interface GroupMember {
  userID: string;
  name: string | null;
  url: string | null;
  joinedText: string | null;
  city: string | null;
  profilePicture: string | null;
}

export interface PageInfo { endCursor: string | null; hasNextPage: boolean; }

export interface GroupsAPI {
  info(groupID: string): Promise<GroupInfo>;
  permissions(groupID: string): Promise<GroupPermissions>;
  rules(groupID: string): Promise<Array<{ ruleID: string; position: number | null; title: string | null; description: string | null }>>;
  members(groupID: string, options?: { query?: string; limit?: number; cursor?: string }): Promise<GroupMember[]>;
  posts(groupID: string, options?: { limit?: number; cursor?: string; sorting?: 'CHRONOLOGICAL' | 'TOP_POSTS' | 'RECENT_ACTIVITY' }): Promise<{ posts: GroupPost[]; pageInfo: PageInfo | null }>;
  createPost(groupID: string, message: string): Promise<{ postID: string | null; groupID: string; body: string; url: string | null; confirmed: boolean }>;
  editPost(postID: string, message: string, options?: { authorID?: string }): Promise<{ postID: string; body: string; confirmed: boolean }>;
  deletePost(postID: string, options?: { authorID?: string }): Promise<{ postID: string; confirmed: boolean }>;
  pinPost(postID: string, options: { groupID: string; authorID?: string; verifyPermissions?: boolean }): Promise<{ postID: string; pinned: boolean; permissionVerified: boolean }>;
  unpinPost(postID: string, options: { groupID: string; authorID?: string; verifyPermissions?: boolean }): Promise<{ postID: string; pinned: boolean; permissionVerified: boolean }>;
  comment(postID: string, message: string, options?: { replyToCommentID?: string }): Promise<{ commentID: string | null; postID: string; body: string; confirmed: boolean }>;
  comments(postID: string, options?: { limit?: number; cursor?: string }): Promise<{ comments: GroupComment[]; pageInfo: PageInfo | null }>;
  deleteComment(postID: string, commentID: string): Promise<{ commentID: string; postID: string; confirmed: boolean }>;
  react(postID: string, reaction: 'LIKE' | 'LOVE' | 'HAHA' | 'WOW' | 'SAD' | 'ANGRY' | 'CARE' | string | null): Promise<{ postID: string; reaction: string | null; confirmed: boolean }>;
  reactions(postID: string, options?: { reaction?: string }): Promise<{ users: Array<{ userID: string; name: string; url: string | null; type: string }>; pageInfo: PageInfo | null }>;
  approveJoinRequest(groupID: string, userID: string, options?: { verifyPermissions?: boolean }): Promise<{ groupID: string; userID: string; approved: boolean; permissionVerified: boolean }>;
  declineJoinRequest(groupID: string, userID: string, options?: { verifyPermissions?: boolean }): Promise<{ groupID: string; userID: string; declined: boolean; permissionVerified: boolean }>;
  removeMember(groupID: string, userID: string, options?: { deletePosts?: boolean; deleteComments?: boolean; verifyPermissions?: boolean }): Promise<{ groupID: string; userID: string; removed: boolean; permissionVerified: boolean }>;
  blockMember(groupID: string, userID: string, options?: { deletePosts?: boolean; deleteComments?: boolean; verifyPermissions?: boolean }): Promise<{ groupID: string; userID: string; blocked: boolean; permissionVerified: boolean }>;
  invite(groupID: string, userIDs: string | string[], options?: { verifyPermissions?: boolean }): Promise<{ groupID: string; invited: string[]; permissionVerified: boolean }>;
  updateInfo(groupID: string, settings: { name?: string; description?: string }, options?: { verifyPermissions?: boolean }): Promise<{ groupID: string; name: string | null; description: string | null; permissionVerified: boolean }>;
  /** Publishes a text post to the logged-in account's timeline (see docs/capabilities.md). */
  createTimelinePost(message: string, options?: { baseState?: 1 | 2 | 3 }): Promise<{ postID: string | null; body: string; url: string | null; confirmed: boolean }>;
  /** Updates the account bio (`ProfileCometSetBioMutation`); max 101 characters. */
  setBio(bio: string): Promise<{ bio: string; confirmed: boolean }>;
  unsupported(operation: string): never;
  readonly UNSUPPORTED: Readonly<Record<string, { reason: string; alternatives: string[] }>>;
}

// ─── Pages / Stories capability objects ───────────────────────────────────────

export interface CapabilityReport {
  supported: boolean;
  reason: string;
  operations: string[];
}

export interface PagesCapability {
  availability(): CapabilityReport & { graphAPI: string };
  unsupported(operation: string): never;
  readonly UNSUPPORTED: Readonly<Record<string, { reason: string; graphAPIAvailable: boolean }>>;
}

export interface StoriesCapability {
  availability(): CapabilityReport & { mediaSupport: string };
  unsupported(operation: string): never;
  readonly UNSUPPORTED: Readonly<Record<string, { reason: string; partial?: string }>>;
}

/** Thread info as returned by the bot-compatible `getThreadInfo`. */
export interface CompatThreadInfo extends ThreadInfo {
  threadID: string;
  threadName: string;
  adminIDs: string[];
  /** `false` when the participant (admin) list could not be fetched. */
  adminIDsComplete: boolean;
}

/** User info as returned by the bot-compatible `getUserInfo`. */
export interface CompatUserInfo extends UserInfo {
  firstName: string;
  thumbSrc: string;
}

/**
 * GoatBot-style message payload accepted by `sendMessage`. Attachment and
 * sticker sends route to `sendAttachments` / `sendSticker`; `url` is appended to
 * the text because there is no link-preview (share card) payload.
 */
export interface CompatMessagePayload {
  body?: string;
  text?: string;
  attachment?: unknown | unknown[];
  attachments?: unknown | unknown[];
  sticker?: string | number;
  url?: string;
  mentions?: Record<string, string>;
  threadID?: string;
  replyTo?: string;
  replyMessageID?: string;
  messageID?: string;
}

export interface MessengerAPI {
  sendMessage(threadID: string, message: string): Promise<SendResult>;
  /** Bot-compatible signature: `sendMessage(payload, threadID, callback?, replyTo?)`. */
  sendMessage(
    payload: CompatMessagePayload | string,
    threadID: string,
    callback?: ((err: Error | null, info: SendResult | null) => void) | string | null,
    replyTo?: string | null,
    isGroup?: boolean
  ): Promise<SendResult | null>;
  sendE2EEMessage(threadID: string, message: string): Promise<SendResult>;
  replyMessage(threadID: string, message: string, replyToMessageID: string): Promise<SendResult>;
  quoteReply(threadID: string, replyToMessageID: string, quoteText: string, replyBody: string): Promise<SendResult>;
  /** `reactToMessage(messageID, threadID, reaction)` or the `(messageID, reaction)` shorthand. */
  reactToMessage(messageID: string, threadID: string, reaction: string): Promise<void>;
  reactToMessage(messageID: string, reaction: string): Promise<void>;
  /**
   * Edits a message this account sent. Facebook acknowledges the edit over
   * LightSpeed (label `742`), so `listen()` must have connected first.
   */
  editMessage(text: string, messageID: string): Promise<{ messageID: string; text: string; acknowledged: boolean }>;
  /** Updates the profile bio (max 101 chars) and reports read-back verification honestly. */
  setBio(bio: string): Promise<{ bio: string; confirmed: boolean; verified: boolean; currentBio: string | null }>;
  updateBio(bio: string): Promise<{ bio: string; confirmed: boolean; verified: boolean; currentBio: string | null }>;
  setProfileBio(bio: string): Promise<{ bio: string; confirmed: boolean; verified: boolean; currentBio: string | null }>;
  /** Reacts to any post by post ID; `null`/`''` removes the reaction. */
  setPostReaction(postID: string, reaction: string | number | null): Promise<{ postID: string; reaction: string | null; confirmed: boolean }>;
  /**
   * Publishes a post and resolves with its URL. Without `groupID` the post
   * targets the account timeline (unverified payload); attachments are rejected.
   */
  createPost(input: { body?: string; url?: string; baseState?: 1 | 2 | 3; groupID?: string; attachment?: unknown }): Promise<string>;
  /** Looks a user up by name and resolves the first numeric user ID. */
  getUserID(query: string): Promise<string | null>;
  /** Session user id (sync, bot-compatible). */
  getCurrentUserID(callback?: (err: Error | null, userID: string | null) => void): string | null;
  /** Bot alias of `fetchThreadInfo`, with `threadName` and `adminIDs` added. */
  getThreadInfo(threadID: string, callback?: (err: Error | null, info: CompatThreadInfo | null) => void): Promise<CompatThreadInfo>;
  /** Bot alias of `fetchUserInfo`; resolves a map keyed by user ID. */
  getUserInfo(userID: string | string[], callback?: (err: Error | null, info: Record<string, CompatUserInfo> | null) => void): Promise<Record<string, CompatUserInfo>>;
  /** Bot alias of `fetchThreadList`. */
  getThreadList(limit?: number, timestamp?: unknown, tags?: unknown, callback?: (err: Error | null, rows: ThreadListItem[] | null) => void): Promise<ThreadListItem[]>;
  /** Bot alias of `reactToMessage`; the thread is resolved from observed messages when omitted. */
  setMessageReaction(emoji: string, messageID: string, threadID?: string, callback?: (err: Error | null, result: unknown) => void): Promise<unknown>;
  /** Bot alias of `addMembers(userID, [threadID])` argument order. */
  addUserToGroup(userID: string, threadID: string, callback?: (err: Error | null, result: unknown) => void): Promise<unknown>;
  /** Bot alias of `removeMember`. */
  removeUserFromGroup(userID: string, threadID: string, callback?: (err: Error | null, result: unknown) => void): Promise<unknown>;
  /** Legacy boolean typing signature. */
  sendTypingIndicator(isTyping: boolean, threadID: string, isGroup?: boolean, callback?: (err: Error | null, result: unknown) => void): Promise<unknown>;
  /** Alias of `unsendMessage`. */
  unsend(messageID: string, callback?: (err: Error | null, result: unknown) => void): Promise<void>;
  /** Alias of `markAsRead`. */
  markRead(threadID: string, callback?: (err: Error | null, result: unknown) => void): Promise<void>;
  /** Accepts both `(threadID, userID, nickname)` and the bot order `(nickname, threadID, userID)`. */
  setNickname(nickname: string, threadID: string, userID: string, callback?: (err: Error | null, result: unknown) => void): Promise<void>;
  removeReaction(messageID: string, threadID: string): Promise<void>;
  unsendMessage(messageID: string): Promise<void>;
  forwardMessage(messageID: string, sourceThreadID: string, destThreadIDs: string[]): Promise<ForwardResult[]>;
  sendImage(threadID: string, source: AttachmentSource, caption?: string): Promise<SendResult>;
  sendAttachments(threadID: string, sources: AttachmentSource[], caption?: string): Promise<SendResult>;
  sendVoiceMessage(threadID: string, source: AttachmentSource): Promise<SendResult>;
  sendDocument(threadID: string, source: AttachmentSource, caption?: string): Promise<SendResult>;
  markAsRead(threadID: string): Promise<void>;
  markAsUnread(threadID: string): Promise<void>;
  startTyping(threadID: string, isGroup?: boolean): Promise<void>;
  stopTyping(threadID: string, isGroup?: boolean): Promise<void>;
  fetchMessageHistory(threadID: string, options?: { limit?: number; before?: number }): Promise<MessageHistoryPage>;
  searchMessages(threadID: string, query: string, options?: { limit?: number }): Promise<MessageSearchResult[]>;
  downloadAttachments(items: DownloadItem[], options?: { destDir?: string }): Promise<DownloadResult[]>;
  fetchSharedMedia(threadID: string, options?: { type?: 'images'|'videos'|'files'|'audio'|'all'; limit?: number; offset?: number }): Promise<SharedMediaPage>;
  createGroup(participantIDs: string[], name?: string): Promise<CreateGroupResult>;
  addMembers(threadID: string, userIDs: string[]): Promise<void>;
  removeMember(threadID: string, userID: string): Promise<void>;
  renameGroup(threadID: string, name: string): Promise<void>;
  changeGroupEmoji(threadID: string, emoji: string): Promise<void>;
  changeGroupPhoto(threadID: string, source: AttachmentSource): Promise<void>;
  changeNickname(threadID: string, userID: string, nickname: string): Promise<void>;
  promoteAdmin(threadID: string, userID: string): Promise<void>;
  demoteAdmin(threadID: string, userID: string): Promise<void>;
  leaveGroup(threadID: string): Promise<void>;
  fetchThreadList(options?: { limit?: number; offset?: number }): Promise<ThreadListItem[]>;
  fetchGroupList(options?: { limit?: number; fetchSize?: number }): Promise<ThreadListItem[]>;
  fetchRecentConversations(options?: { limit?: number }): Promise<ThreadListItem[]>;
  fetchUnreadConversations(options?: { limit?: number; fetchSize?: number }): Promise<ThreadListItem[]>;
  archiveConversation(threadID: string): Promise<void>;
  unarchiveConversation(threadID: string): Promise<void>;
  muteConversation(threadID: string, muteSeconds?: number): Promise<void>;
  unmuteConversation(threadID: string): Promise<void>;
  searchThreads(query: string, options?: { limit?: number }): Promise<ThreadSearchResult[]>;
  fetchSyncSequenceId(): Promise<string>;
  fetchThreadInfo(threadID: string): Promise<ThreadInfo>;
  fetchThreadParticipants(threadID: string): Promise<ThreadParticipant[]>;
  fetchUserInfo(userID: string): Promise<UserInfo>;
  fetchUserProfile(userID: string): Promise<UserProfile>;
  searchUsers(query: string, options?: { limit?: number }): Promise<SearchResult[]>;
  fetchFriendList(options?: { limit?: number }): Promise<FriendEntry[]>;
  /**
   * Sends media through the universal pipeline. Validates each file from its
   * bytes and only resolves once Facebook confirms the message.
   */
  sendMedia(threadID: string, sources: MediaSource[] | MediaSource, options?: SendMediaOptions): Promise<SendMediaResult>;
  /** Uploads media without sending a message. Resolves with confirmed attachment IDs. */
  uploadMedia(sources: MediaSource[], options?: UploadMediaOptions): Promise<UploadedAttachment[]>;
  /** Sends a sticker by its Facebook sticker ID. */
  sendSticker(threadID: string, stickerID: string | number): Promise<SendResult>;
  readonly groups: GroupsAPI;
  readonly pages: PagesCapability;
  readonly stories: StoriesCapability;
  readonly media: MediaPipeline;
  /** Releases any temporary files the media pipeline created. Safe at shutdown. */
  disposeMedia(): Promise<void>;
}

// ─── Client ───────────────────────────────────────────────────────────────────

export interface KaishaClient {
  readonly events:   KaishaEventEmitter;
  readonly api:      MessengerAPI;
  readonly session:  Session;
  readonly plugins:  PluginSystem;
  readonly health:   HealthMonitorInstance;
  readonly media:    MediaPipeline;
  readonly groups:   GroupsAPI;
  readonly pages:    PagesCapability;
  readonly stories:  StoriesCapability;
  listen():          Promise<void>;
  /** Full reconnect: tear the connection down and listen again. */
  reconnect():       Promise<void>;
  connectE2EE():     Promise<E2EEConnectionInfo>;
  /** Key-free E2EE readiness state; null when E2EE is disabled. */
  e2eeStatus():      E2EEStatus | null;
  /**
   * Opt-in diagnostic that fetches this device's own prekey bundle to see which
   * signed prekey the server serves. Consumes one server-side one-time prekey.
   */
  verifyE2EEServerSignedPreKey(): Promise<{
    verified: boolean;
    serverSignedPreKeyId: number | null;
    localSignedPreKeyId: number | null;
  }>;
  disconnect():      Promise<void>;
  isConnected():     boolean;
  use(plugin: KaishaPlugin, options?: Record<string, unknown>): Promise<void>;
  addMiddleware(fn: MiddlewareFn): void;
}

// ─── Security ─────────────────────────────────────────────────────────────────

export interface SecureStorage {
  save(value: unknown): void;
  load(): unknown;
  exists(): boolean;
  delete(): void;
}

export interface CredentialVault {
  set(key: string, value: string): void;
  get(key: string): string | undefined;
  remove(key: string): void;
  clear(): void;
  save(): void;
  load(): void;
  exists(): boolean;
}

export interface EncryptedCache {
  set(key: string, value: unknown, ttlSeconds?: number): void;
  get(key: string): unknown;
  has(key: string): boolean;
  delete(key: string): void;
  clear(): void;
  save(): void;
  load(): void;
}

export interface TokenManager {
  setToken(name: string, value: string, ttlSeconds?: number): void;
  getToken(name: string): string | null;
  isExpired(name: string): boolean;
  removeToken(name: string): void;
  save(): void;
  load(): void;
}

export function createSecureStorage(filePath: string, passphrase: string): SecureStorage;
export function createCredentialVault(filePath: string, passphrase: string): CredentialVault;
export function createEncryptedCache(filePath: string, passphrase: string): EncryptedCache;
export function createTokenManager(filePath: string, passphrase: string): TokenManager;
export function backupSession(session: Session, filePath: string, passphrase: string): void;
export function restoreSession(filePath: string, passphrase: string): SessionData & { _backedUpAt: number };

// ─── Primary export ───────────────────────────────────────────────────────────

export function login(
  credentials: KaishaCredentials,
  config?: KaishaConfig
): Promise<KaishaClient>;

// ─── Cache Manager ────────────────────────────────────────────────────────────

export interface CacheStats {
  size: number;
  hits: number;
  misses: number;
  evictions: number;
}

export interface CacheManagerOptions {
  defaultTtlMs ? : number;
  maxSize ? : number;
  sweepIntervalMs ? : number;
}

export interface CacheManager {
  set(key: string, value: unknown, ttlMs ? : number): void;
  get(key: string): unknown;
  has(key: string): boolean;
  delete(key: string): void;
  clear(): void;
  getOrFetch < T > (key: string, loader: () => T | Promise < T > , ttlMs ? : number): Promise < T > ;
  keys(): string[];
  stats(): CacheStats;
  stop(): void;
}

export function createCacheManager(options ? : CacheManagerOptions): CacheManager;

// ─── Retry Manager ────────────────────────────────────────────────────────────

export interface RetryOptions {
  maxAttempts ? : number;
  baseDelayMs ? : number;
  maxDelayMs ? : number;
  jitterMs ? : number;
  timeoutMs ? : number;
  shouldRetry ? : (err: Error, attempt: number) => boolean;
  onRetry ? : (err: Error, attempt: number, delayMs: number) => void;
}

export interface RetryManager {
  execute < T > (fn: () => T | Promise < T > ): Promise < T > ;
  wrap < F extends(...args: unknown[]) => unknown > (fn: F): (...args: Parameters < F > ) => Promise < Awaited < ReturnType < F >>> ;
}

export function createRetryManager(options ? : RetryOptions): RetryManager;

// ─── Request Manager ──────────────────────────────────────────────────────────

export interface RequestManagerOptions {
  maxRetries ? : number;
  retryDelay ? : number;
  cacheTtlMs ? : number;
  maxCacheSize ? : number;
}

export interface RequestManager {
  post(url: string, extra ? : Record < string, string | number | boolean > , headers ? : Record < string, string > ): Promise < unknown > ;
  cachedPost(cacheKey: string, url: string, extra ? : Record < string, string | number | boolean > , ttlMs ? : number): Promise < unknown > ;
  graphql(docID: string, variables: Record < string, unknown > ): Promise < unknown > ;
  buildBody(extra ? : Record < string, string | number | boolean > ): string;
  parseFB(raw: unknown): unknown;
  cacheStats(): CacheStats;
  invalidate(key: string): void;
  clearCache(): void;
}

export function createRequestManager(
  session: Session,
  httpClient: object,
  logger: Logger,
  options ? : RequestManagerOptions
): RequestManager;

// ─── Additional error types ───────────────────────────────────────────────────

export class RateLimitError extends NetworkError {
  retryAfterMs ? : number;
}

export class ValidationError extends KaishaError {
  field ? : string;
}

export class MediaError extends KaishaError {
  code ? : string;
}

export class UnsupportedFormatError extends MediaError {
  format ? : string;
}

export class MediaValidationError extends MediaError {
  field ? : string;
}

export class UploadError extends MediaError {
  statusCode ? : number;
  phase ? : 'spool' | 'request' | 'parse' | 'confirm';
}

/** Thrown when Facebook's GraphQL endpoint returns errors or an empty payload. */
export class GraphQLRequestError extends KaishaError {
  operation ? : string;
  statusCode ? : number;
  errors ? : Array<object>;
}

/** Thrown when an admin-only operation is attempted from a non-admin account. */
export class PermissionError extends KaishaError {
  operation ? : string;
  requiredRole ? : 'admin' | 'moderator' | 'member';
}

/** Thrown for operations Facebook's web surface does not expose. */
export class NotSupportedError extends KaishaError {
  operation : string;
  reason ? : string;
  alternatives : string[];
}

// ─── Logger extension ─────────────────────────────────────────────────────────

// Extend the Logger interface to include withFields
export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  child(namespace: string): Logger;
  withFields(fields: Record < string, unknown > ): Logger;
}

// ─── Client extension ─────────────────────────────────────────────────────────

// KaishaClient now includes the request manager
export interface KaishaClient {
  readonly events: KaishaEventEmitter;
  readonly api: MessengerAPI;
  readonly session: Session;
  readonly plugins: PluginSystem;
  readonly health: HealthMonitorInstance;
  readonly request: RequestManager;
  listen(): Promise < void > ;
  disconnect(): Promise<void>;
  isConnected(): boolean;
  use(plugin: KaishaPlugin, options ? : Record < string, unknown > ): Promise < void > ;
  addMiddleware(fn: MiddlewareFn): void;
}

// ─── Automation system ────────────────────────────────────────────────────────

/** Storage adapter used by the automation system. */
export interface AutomationStore {
  kind: string;
  get(collection: string, key: string): unknown | Promise<unknown>;
  set(collection: string, key: string, value: unknown): void | Promise<void>;
  delete(collection: string, key: string): void | Promise<void>;
  list(collection: string): Array<{ key: string; value: any }> | Promise<Array<{ key: string; value: any }>>;
  clear(collection: string): void | Promise<void>;
  push(collection: string, value: unknown, options?: { max?: number }): Promise<unknown>;
  close?(): Promise<void>;
}

export interface AutomationOptions {
  /** Use an existing store (takes precedence over everything else). */
  store?: AutomationStore;
  /** Persist to an atomically written JSON file. */
  storeFile?: string;
  /** Persist through an existing MongoDB `Db`/client handle. No driver is bundled. */
  mongoDb?: { collection(name: string): unknown };
  mongoPrefix?: string;
  /** Senders allowed to run `kaisha automation …` / `kaisha backup gc …`. */
  adminIDs?: string[];
  /** Command prefix, default `kaisha`. */
  prefix?: string;
  /** Receives every notification an automation raises. */
  onNotification?: (notification: AutomationNotification) => void | Promise<void>;
  /** Side channel for automation-emitted events. */
  onEvent?: (event: string, payload: unknown) => void;
  maxHistory?: number;
  maxMembers?: number;
  backupRetention?: number;
  onWarning?: (message: string) => void;
}

export interface AutomationNotification {
  automation: string;
  level: 'info' | 'warning' | 'error';
  title?: string;
  body?: string;
  threadID?: string;
  at?: string;
  data?: Record<string, unknown>;
}

export interface AutomationConfigSchema {
  [option: string]: string | number | boolean | string[] | object[] | null;
}

export interface AutomationDescription {
  name: string;
  group: 'messenger' | 'group' | 'account';
  description: string;
  available: boolean;
  unavailableReason: string | null;
  enabled: boolean;
  config: AutomationConfigSchema;
  defaults: AutomationConfigSchema;
  events: string[];
  schedule: { intervalMs: number } | null;
  listening: boolean;
  runCount: number;
  failureCount: number;
  lastRunAt: number | null;
  lastError: string | null;
  updatedAt: string | null;
}

export interface AutomationHistoryEntry {
  automation: string;
  event: string;
  status: 'ok' | 'error' | 'skipped';
  at: string;
  durationMs?: number;
  error?: string;
  reason?: string;
  result?: unknown;
}

export interface AutomationStatus {
  total: number;
  enabled: number;
  available: number;
  unavailable: string[];
  listening: number;
  jobs: Array<{ key: string; owner: string | null; intervalMs: number; runs: number; failures: number; inFlight: boolean }>;
  jobCount: number;
  byGroup: { messenger: number; group: number; account: number };
  shutdown: boolean;
}

export interface AutomationManager {
  init(options?: { resume?: boolean }): Promise<{ restored: number; started: number }>;
  list(): AutomationDescription[];
  get(name: string): AutomationDescription;
  enable(name: string | string[], config?: AutomationConfigSchema): AutomationDescription | Array<AutomationDescription | { name: string; enabled: false; skipped: string }>;
  disable(name: string | string[]): AutomationDescription | AutomationDescription[];
  configure(name: string, config: AutomationConfigSchema): AutomationDescription;
  status(): AutomationStatus;
  enableAll(options?: { group?: 'messenger' | 'group' | 'account' }): Array<{ name: string; enabled: boolean }>;
  disableAll(): Array<{ name: string; enabled: boolean }>;
  history(options?: { name?: string; limit?: number }): Promise<AutomationHistoryEntry[]>;
  /** Resolves once every queued settings write has been flushed. */
  flushSettings(): Promise<void>;
  runNow(name: string): Promise<{ status: 'ok' | 'error' | 'skipped'; result?: unknown; error?: string }>;
  reattach(): { reattached: number; jobs: number };
  shutdown(): Promise<void>;
  listenersFor(name: string): string[];
  readonly definitions: () => unknown[];
}

export interface GroupBackupMember {
  userID: string;
  name: string | null;
  url: string | null;
}

export interface GroupBackupRecord {
  backupID: string;
  groupID: string;
  groupName: string | null;
  createdAt: string;
  reason: string;
  status: 'complete' | 'partial';
  info: Record<string, string | number | null>;
  members: GroupBackupMember[];
  memberCount: number;
  membersComplete: boolean;
  /** Always `null`: Facebook's web surface exposes no admin flag for others. */
  admins: null;
  /** Always `null`: Facebook's web surface exposes no moderator flag. */
  moderators: null;
  roleSource: 'unavailable';
  previousBackupID: string | null;
  changes: { added: string[]; removed: string[]; infoChanged: string[] };
  limitations: string[];
  checksum: string;
  schemaVersion: number;
  deduplicated?: boolean;
}

export interface BackupRestorePlan {
  backupID: string;
  groupID: string;
  liveMemberCount: number;
  backupMemberCount: number;
  missingMembers: string[];
  newMembers: string[];
  infoDiff: Array<{ field: string; backup: unknown; live: unknown }>;
  actions: Array<{ type: string; available: boolean; userIDs?: string[]; note: string }>;
  limitations: string[];
  applied: boolean;
  skippedReason?: string;
  performed?: Array<Record<string, unknown>>;
  membershipRestored?: boolean;
  note?: string;
}

export interface GroupBackupService {
  createGroupBackup(groupID: string, options?: { reason?: string; limit?: number }): Promise<GroupBackupRecord>;
  getGroupBackup(groupID: string): Promise<GroupBackupRecord | null>;
  getHistory(groupID: string, options?: { limit?: number }): Promise<Array<Record<string, unknown>>>;
  listGroups(): Promise<Array<{ groupID: string; groupName: string | null; backupCount: number; lastBackupAt: string | null }>>;
  exportBackup(target: string, options?: { format?: 'json' | 'csv'; byID?: boolean }): Promise<string>;
  /** Alias of `exportBackup`. */
  export(target: string, options?: { format?: 'json' | 'csv'; byID?: boolean }): Promise<string>;
  previewRestore(backupID: string): Promise<BackupRestorePlan>;
  restore(backupID: string, options?: { inviteMissing?: boolean; updateInfo?: boolean }): Promise<BackupRestorePlan>;
  gc(options?: { keep?: number }): Promise<{ groups: number; removed: number }>;
  setSchedule(schedule?: { enabled?: boolean; intervalMs?: number; groupIDs?: string[]; notifyAdmins?: boolean }): Promise<Record<string, unknown>>;
  getSchedule(): Promise<Record<string, unknown> | null>;
  getLogs(options?: { limit?: number }): Promise<Array<Record<string, unknown>>>;
  readonly LIMITATIONS: readonly string[];
}

export interface AutomationCommandInput {
  text: string;
  senderID?: string;
  isAdmin?: boolean;
}

export interface AutomationCommandResult {
  ok: boolean;
  reply: string;
  data?: unknown;
}

export type AutomationCommandHandler = (input: AutomationCommandInput) => Promise<AutomationCommandResult>;

export function createAutomationSystem(params: {
  client: KaishaClient;
  logger?: Logger;
  options?: AutomationOptions;
}): {
  store: AutomationStore;
  manager: AutomationManager;
  backup: GroupBackupService;
  commands: AutomationCommandHandler;
  scheduler: { list(): unknown[]; size(): number; stopAll(): void };
  start(options?: { resume?: boolean }): Promise<{ restored: number; started: number }>;
  shutdown(): Promise<void>;
};

export function createAutomationManager(deps: object): AutomationManager;
export function createBackupService(options: object): GroupBackupService;
export function createScheduler(deps: object): object;
export function createCommandHandler(options: { manager: AutomationManager; backup?: GroupBackupService; adminIDs?: string[]; prefix?: string }): AutomationCommandHandler;
export function createMemoryStore(): AutomationStore;
export function createFileStore(options: { file: string; onWarning?: (message: string) => void }): AutomationStore;
export function createMongoStore(options: { db: object; prefix?: string }): AutomationStore;

// ─── Client extension: automation ─────────────────────────────────────────────

export interface KaishaClient {
  /** Automation manager (`api.automation` mirrors this). */
  readonly automation: AutomationManager;
  /** Group backup service (`api.backup` mirrors this). */
  readonly backup: GroupBackupService;
  /** Handler for `kaisha automation …` / `kaisha backup gc …` commands. */
  readonly automationCommands: AutomationCommandHandler;
  /** The store backing automation state (memory, JSON file or MongoDB). */
  readonly automationStore: AutomationStore;
}

/** Thrown when a named resource (automation, backup record) does not exist. */
export class NotFoundError extends KaishaError {
  code: 'NOT_FOUND';
  resource?: string;
  identifier?: string;
}
