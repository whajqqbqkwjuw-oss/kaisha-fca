'use strict';

/**
 * Example: Group administration
 *
 * Reads group info, rules, posts and members, then shows the permission gate
 * before a privileged action (approving a join request).
 *
 * Usage:
 *   EMAIL=you@example.com PASSWORD=secret GROUP_ID=<group_id> \
 *     node examples/group-admin.js
 *
 * Optional:
 *   APPROVE_USER_ID=<user_id>   approve a pending join request
 *   POST_TEXT="Hello group"     publish a post
 *   VERIFY=0                    skip the admin pre-check (fewer requests)
 */

const { login } = require('../src/index');

async function main() {
  const { EMAIL, PASSWORD, GROUP_ID: groupID, APPROVE_USER_ID, POST_TEXT, VERIFY } = process.env;

  if (!EMAIL || !PASSWORD || !groupID) {
    console.error('Set EMAIL, PASSWORD and GROUP_ID before running this example.');
    process.exit(1);
  }

  const client = await login({ email: EMAIL, password: PASSWORD });
  const groups = client.groups;

  const info = await groups.info(groupID);
  console.log(`Group: ${info.name} (${info.groupID})`);
  console.log(`  Members: ${info.memberCount ?? 'unknown'}${info.memberCountSource ? ` (via ${info.memberCountSource})` : ''}`);
  console.log(`  Privacy: ${info.privacy ?? 'unknown'}`);
  console.log(`  Viewer is member: ${info.isMember} · admin: ${info.isAdmin}`);

  const permissions = await groups.permissions(groupID);
  console.log(`  Permissions: ${JSON.stringify(permissions)}`);
  console.log('  Note: Facebook exposes no moderator flag on the web, so isModerator is null.');

  const rules = await groups.rules(groupID);
  if (rules.length > 0) {
    console.log('\nRules:');
    for (const rule of rules) console.log(`  ${rule.position ?? '-'}. ${rule.title ?? ''} ${rule.description ?? ''}`.trimEnd());
  }

  const { posts, pageInfo } = await groups.posts(groupID, { limit: 5 });
  console.log(`\nLatest posts (${posts.length}):`);
  for (const post of posts) {
    console.log(`  ${post.postID} · ${post.authorName ?? 'unknown'} · ${post.reactionCount ?? 0} reactions · ${post.body.slice(0, 60)}`);
  }
  if (pageInfo) console.log(`  Next page cursor: ${pageInfo.endCursor ?? '(none)'}`);

  const members = await groups.members(groupID, { limit: 5 });
  console.log(`\nMembers sample (${members.length}):`);
  for (const member of members) console.log(`  ${member.userID} · ${member.name ?? 'unknown'}`);

  if (POST_TEXT) {
    const created = await groups.createPost(groupID, POST_TEXT);
    console.log(`\nPost created: ${created.postID ?? '(Facebook returned no ID)'} · confirmed=${created.confirmed}`);
  }

  if (APPROVE_USER_ID) {
    try {
      const result = await groups.approveJoinRequest(groupID, APPROVE_USER_ID, {
        verifyPermissions: VERIFY !== '0',
      });
      console.log(`\nApproved ${result.userID} · permissionVerified=${result.permissionVerified}`);
    } catch (err) {
      // PermissionError when the account is not an admin — nothing was sent.
      console.error(`\n${err.name} [${err.code}]: ${err.message}`);
      process.exitCode = 1;
    }
  }

  console.log('\nOperations Facebook does not expose:');
  for (const [operation, details] of Object.entries(groups.UNSUPPORTED)) {
    console.log(`  ${operation}: ${details.reason}`);
  }

  process.exit(0);
}

main().catch((err) => {
  console.error(`${err.name} [${err.code || 'no-code'}]: ${err.message}`);
  process.exit(1);
});
