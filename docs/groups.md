# Facebook Groups administration

`client.groups` (also `client.api.groups`) manages Facebook Groups through the
same persisted GraphQL queries the facebook.com front end uses. Every operation
in this module maps to a request Facebook's own web client sends; the operation
table lives in `src/graphql.js`.

```js
const info = await client.groups.info('123456789012345');
console.log(info.name, info.memberCount, info.isAdmin);
```

## What works

| Area | Method | Notes |
|---|---|---|
| Info | `info(groupID)` | Name, description, privacy, discoverability, member count |
| Permissions | `permissions(groupID)` | `isAdmin`, `isMember`, `isModerator` (always `null`) |
| Rules | `rules(groupID)` | Ordered rule list |
| Members | `members(groupID, { query, limit })` | Search or sample the member list |
| Feed | `posts(groupID, { limit, cursor, sorting })` | Chronological, top posts, recent activity |
| Publishing | `createPost(groupID, message)` | Returns the post ID when Facebook echoes one |
| Editing | `editPost(postID, message, { authorID })` | Author-only; not every post type is editable |
| Deleting | `deletePost(postID, { authorID })` | Own posts, or any post the account moderates |
| Pinning | `pinPost` / `unpinPost(postID, { groupID })` | Admin-only, verified by default |
| Comments | `comment`, `comments`, `deleteComment` | Includes replies via `replyToCommentID` |
| Reactions | `react(postID, reaction)`, `reactions(postID)` | `null` removes the current reaction |
| Requests | `approveJoinRequest`, `declineJoinRequest` | Admin-only, verified by default |
| Membership | `removeMember`, `blockMember`, `invite` | Admin-only; optional content deletion |
| Settings | `updateInfo(groupID, { name, description })` | Admin-only |

Reactions: `LIKE`, `LOVE`, `HAHA`, `WOW`, `SAD`, `ANGRY`, `CARE`, a raw
`feedback_reaction_id`, or `null` to remove.

## Permission handling

Privileged operations (`pinPost`, `unpinPost`, `approveJoinRequest`,
`declineJoinRequest`, `removeMember`, `blockMember`, `invite`, `updateInfo`) check
the viewer's role first:

- `isAdmin === true` → the operation runs, result carries `permissionVerified: true`.
- `isAdmin === false` → `PermissionError` (code `FB_PERMISSION_DENIED`); nothing
  is sent to Facebook.
- `isAdmin === null` (Facebook did not expose the flag) → the operation runs
  because the account may still have rights, but the result carries
  `permissionVerified: false` and a warning is logged. Kaisha never claims a
  permission it could not confirm.

Pass `verifyPermissions: false` to skip the pre-check (one fewer request). The
result then reports `permissionVerified: false`.

Facebook's web payload exposes **no moderator flag**, so `permissions().isModerator`
is always `null`. Kaisha does not guess moderator status.

## Honest response semantics

GraphQL mutations do not always echo a per-target result. The contract is:

- `confirmed: true` / `approved: true` etc. means **Facebook accepted the
  mutation and returned a data payload without errors**.
- A post/comment ID is returned only when Facebook echoed one. `createPost`
  reports `postID: null, confirmed: false` when the response carried no ID —
  it does not invent one.
- An **empty payload** (what Facebook returns to throttled or stale-token
  clients) raises `GraphQLRequestError`. It is never treated as success.
  Tokens are refreshed once and the request retried exactly once before failing.

## Not supported (and why)

Facebook's web surface has no reachable endpoint for these. Each one throws
`NotSupportedError` with the reason and any working alternative — Kaisha never
substitutes a different operation silently.

```js
try {
  client.groups.unsupported('lockComments');
} catch (err) {
  console.error(err.code, err.reason, err.alternatives);
}
```

| Operation | Reason |
|---|---|
| `assignModerator` / `removeModerator` | No moderator-assignment endpoint on the web; app-only |
| `assignAdmin` | Admin changes are app-only |
| `banList` / `unban` | No ban-list query or unban mutation |
| `lockComments` | No post-level comment-locking mutation |
| `reportedPosts` | Admin-home moderation queue is not reachable |
| `pendingPosts` | Author-approval has no mutation; only membership requests can be approved |
| `membershipQuestions` | App-only |
| `groupSettings` | Only name/description/discoverability are exposed on the web |

`client.groups.UNSUPPORTED` lists all of them programmatically.

## Errors

| Class | Code | When |
|---|---|---|
| `ValidationError` | — | Bad argument (non-numeric ID, empty message, out-of-range limit) |
| `PermissionError` | `FB_PERMISSION_DENIED` | The account is not an admin for a privileged operation |
| `GraphQLRequestError` | `FB_GRAPHQL_ERROR` | Facebook returned errors, a non-200 status, an unparsable body or an empty payload |
| `NotSupportedError` | `FB_NOT_SUPPORTED` | The operation is not exposed by Facebook's web surface |

## Testing

`test/graphql.test.js` and `test/groups.test.js` cover request construction,
response parsing, permission gating, paging and every unsupported operation with
a mocked HTTP layer. No live Facebook account is required — and none is used in
CI, because driving admin mutations against a real group is not acceptable in an
automated test suite.
