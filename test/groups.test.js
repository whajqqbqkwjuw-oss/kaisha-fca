'use strict';

// Groups API: exact request construction, response parsing, permission gating
// and honest reporting of operations Facebook does not expose.
//
// The Relay client is faked so the request bodies can be asserted precisely;
// nothing here contacts Facebook.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createGroupsAPI, REACTIONS, parseCount, resolveReaction } = require('../src/groups');
const {
  PermissionError,
  NotSupportedError,
  ValidationError,
  GraphQLRequestError,
} = require('../src/errors');

/**
 * @param {object} replies  Map of operation name → documents (or a function).
 */
function fakeRelay(replies = {}) {
  const calls = [];
  let mutationID = 0;
  return {
    calls,
    userID: '100000000000001',
    nextMutationID: () => String(++mutationID),
    async post(name, variables, options = {}) {
      calls.push({ name, variables, options });
      const reply = typeof replies[name] === 'function' ? replies[name](variables, calls.length) : replies[name];
      if (reply instanceof Error) throw reply;
      return reply || [{ data: { ok: true } }];
    },
  };
}

function makeGroups(relay, httpClient = {}) {
  return createGroupsAPI({
    session: { data: { userID: '100000000000001' } },
    httpClient: {
      get: async () => ({ data: '' }),
      ...httpClient,
    },
    logger: { debug() {}, warn() {}, error() {} },
    relay,
  });
}

function groupNode(extra = {}) {
  return [{
    data: {
      group: {
        __typename: 'Group',
        id: '42',
        name: 'Kalibo Photographers',
        url: 'https://www.facebook.com/groups/42/',
        description: 'Photos from Aklan',
        privacy_info: { title: { text: 'Private group' }, description: { text: 'Only members can see who is in the group' } },
        discoverability_info: { title: { text: 'Visible' } },
        viewer_join_state: 'MEMBER',
        is_viewer_member: true,
        if_viewer_can_see_admin_home: true,
        ...extra,
      },
    },
  }];
}

// ─── info / permissions ─────────────────────────────────────────────────────

test('info() parses the group node', async () => {
  const relay = fakeRelay({ groupInfo: groupNode(), groupLayout: [{ data: {} }] });
  const info = await makeGroups(relay).info('42');

  assert.equal(info.groupID, '42');
  assert.equal(info.name, 'Kalibo Photographers');
  assert.equal(info.description, 'Photos from Aklan');
  assert.equal(info.privacy, 'Private group');
  assert.equal(info.discoverability, 'Visible');
  assert.equal(info.isMember, true);
  assert.equal(info.isAdmin, true);
  assert.equal(info.memberCount, null, 'no About page content was served in this test');
  assert.equal(info.memberCountSource, null);
  assert.equal(relay.calls[0].name, 'groupInfo');
});

test('info() falls back to the About page for the member count', async () => {
  const relay = fakeRelay({ groupInfo: groupNode(), groupLayout: [{ data: {} }] });
  const groups = makeGroups(relay, {
    get: async (url) => {
      assert.match(url, /\/groups\/42\/about\/$/);
      return { data: 'x"group_total_members_info_text":"12,345 members"y' };
    },
  });

  const info = await groups.info('42');
  assert.equal(info.memberCount, 12345);
  assert.equal(info.memberCountText, '12,345 members');
  assert.equal(info.memberCountSource, 'about-page');
});

test('info() keeps the GraphQL member count when present', async () => {
  const relay = fakeRelay({ groupInfo: groupNode({ member_count: 900 }), groupLayout: [{ data: {} }] });
  const groups = makeGroups(relay, { get: async () => { throw new Error('must not be called'); } });
  const info = await groups.info('42');
  assert.equal(info.memberCount, 900);
  assert.equal(info.memberCountSource, 'graphql');
});

test('info() survives a failed layout query and a failed About page', async () => {
  const relay = fakeRelay({
    groupInfo: groupNode(),
    groupLayout: new GraphQLRequestError('layout down'),
  });
  const groups = makeGroups(relay, { get: async () => { throw new Error('about page down'); } });
  const info = await groups.info('42');
  assert.equal(info.name, 'Kalibo Photographers');
  assert.equal(info.memberCount, null);
});

test('info() fails clearly when the response has no group node', async () => {
  const relay = fakeRelay({ groupInfo: [{ data: {} }], groupLayout: [] });
  await assert.rejects(
    makeGroups(relay).info('42'),
    (err) => err instanceof GraphQLRequestError && /no group node/.test(err.message),
  );
});

test('permissions() reports admin, member and the unknown moderator flag', async () => {
  const groups = makeGroups(fakeRelay({ groupInfo: groupNode() }));
  const perms = await groups.permissions('42');
  assert.deepEqual(
    { isAdmin: perms.isAdmin, isMember: perms.isMember, isModerator: perms.isModerator, state: perms.viewerJoinState },
    { isAdmin: true, isMember: true, isModerator: null, state: 'MEMBER' },
  );
});

test('permissions() reports isAdmin=false for a plain member', async () => {
  const relay = fakeRelay({ groupInfo: groupNode({ if_viewer_can_see_admin_home: null }) });
  const perms = await makeGroups(relay).permissions('42');
  assert.notEqual(perms.isAdmin, true, 'a null admin flag must not be reported as admin');
});

// ─── posts ──────────────────────────────────────────────────────────────────

test('createPost() builds the composer payload and returns the post ID', async () => {
  const relay = fakeRelay({
    createGroupPost: [{
      data: {
        story_create: {
          post_id: '777',
          story: { url: 'https://www.facebook.com/groups/42/posts/777/' },
        },
      },
    }],
  });
  const api = makeGroups(relay);
  const result = await api.createPost('42', 'Hello group');

  assert.deepEqual(
    { postID: result.postID, groupID: result.groupID, body: result.body, confirmed: result.confirmed },
    { postID: '777', groupID: '42', body: 'Hello group', confirmed: true },
  );

  const { variables } = relay.calls[0];
  assert.equal(variables.input.audience.to_id, '42');
  assert.equal(variables.input.actor_id, '100000000000001');
  assert.equal(variables.input.message.text, 'Hello group');
  assert.equal(variables.input.composed_text.blocks[0], 'Hello group');
  assert.equal(variables.input.client_mutation_id, '1');
  assert.equal(variables.renderLocation, 'group');
  assert.equal(variables.isGroup, true);
});

test('createPost() reports confirmed=false when Facebook echoes no post ID', async () => {
  const relay = fakeRelay({ createGroupPost: [{ data: {} }] });
  const result = await makeGroups(relay).createPost('42', 'Hello');
  assert.equal(result.postID, null);
  assert.equal(result.confirmed, false);
});

test('createPost() reads the post ID out of a permalink URL', async () => {
  const relay = fakeRelay({
    createGroupPost: [{ data: { story_create: { story: { url: 'https://www.facebook.com/groups/42/permalink/888/' } } } }],
  });
  const result = await makeGroups(relay).createPost('42', 'Hello');
  assert.equal(result.postID, '888');
  assert.equal(result.confirmed, true);
});

test('createPost() validates its arguments', async () => {
  const api = makeGroups(fakeRelay());
  await assert.rejects(api.createPost('', 'x'), (err) => err instanceof ValidationError);
  await assert.rejects(api.createPost('42', '   '), (err) => err instanceof ValidationError);
  await assert.rejects(api.createPost('42', 7), (err) => err instanceof ValidationError);
});

test('posts() parses feed stories with counts and paging', async () => {
  const relay = fakeRelay({
    groupPosts: [{
      data: {
        group_feed: {
          edges: [{
            node: {
              __isFeedUnit: 'Story',
              post_id: '777',
              to: { id: '42' },
              actors: [{ id: '999', name: 'Maria' }],
              message: { text: 'Sunset over Boracay' },
              creation_time: 1700000000,
              wwwURL: 'https://www.facebook.com/groups/42/posts/777/',
              reaction_count: { count: 12 },
              total_comment_count: 3,
              share_count: { count: 1 },
              is_pinned: true,
            },
          }],
          page_info: { end_cursor: 'cursor-2', has_next_page: true },
        },
      },
    }],
  });

  const result = await makeGroups(relay).posts('42', { limit: 5 });
  assert.equal(result.posts.length, 1);
  const post = result.posts[0];
  assert.deepEqual(
    { postID: post.postID, authorName: post.authorName, body: post.body, reactions: post.reactionCount, comments: post.commentCount, pinned: post.isPinned },
    { postID: '777', authorName: 'Maria', body: 'Sunset over Boracay', reactions: 12, comments: 3, pinned: true },
  );
  assert.equal(post.timestamp, 1700000000000);
  assert.deepEqual(result.pageInfo, { endCursor: 'cursor-2', hasNextPage: true });

  const { variables } = relay.calls[0];
  assert.equal(variables.count, 5);
  assert.equal(variables.id, '42');
  assert.equal(variables.sortingSetting, 'CHRONOLOGICAL');
  assert.equal(variables.feedType, 'DISCUSSION');
});

test('posts() validates limit and sorting', async () => {
  const api = makeGroups(fakeRelay());
  await assert.rejects(api.posts('42', { limit: 0 }), (err) => err instanceof ValidationError);
  await assert.rejects(api.posts('42', { limit: 500 }), (err) => err instanceof ValidationError);
  await assert.rejects(api.posts('42', { sorting: 'RANDOM' }), (err) => err instanceof ValidationError);
});

test('editPost() sends a story ID and the new text', async () => {
  const relay = fakeRelay({ editGroupPost: [{ data: {} }] });
  const result = await makeGroups(relay).editPost('777', 'Updated text', { authorID: '42' });

  assert.equal(result.confirmed, true);
  const { variables } = relay.calls[0];
  assert.equal(variables.input.story_id, '42_777');
  assert.equal(variables.input.message.text, 'Updated text');
  assert.equal(variables.input.composer_type, 'edit');
});

test('deletePost() encodes the story ID', async () => {
  const relay = fakeRelay({ deleteGroupPost: [{ data: {} }] });
  await makeGroups(relay).deletePost('777', { authorID: '42' });
  assert.equal(relay.calls[0].variables.input.story_id, '42_777');
  assert.equal(relay.calls[0].variables.input.story_location, 'PERMALINK');
});

test('pinPost()/unpinPost() require an admin and carry the group ID', async () => {
  const relay = fakeRelay({
    groupInfo: groupNode(),
    pinGroupPost: [{ data: {} }],
    unpinGroupPost: [{ data: {} }],
  });
  const api = makeGroups(relay);

  const pinned = await api.pinPost('777', { groupID: '42', authorID: '42' });
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.permissionVerified, true);

  const pinCall = relay.calls.find((call) => call.name === 'pinGroupPost');
  assert.equal(pinCall.variables.input.group_id, '42');
  assert.equal(pinCall.variables.input.story_id, '42_777');
  assert.equal(pinCall.options.tolerateFieldErrors, true);

  const unpinned = await api.unpinPost('777', { groupID: '42', authorID: '42' });
  assert.equal(unpinned.pinned, false);
});

test('privileged operations refuse to run for a non-admin', async () => {
  const relay = fakeRelay({ groupInfo: [{ data: { group: { __typename: 'Group', id: '42', viewer_is_admin: false } } }] });
  const api = makeGroups(relay);

  await assert.rejects(
    api.pinPost('777', { groupID: '42' }),
    (err) => {
      assert.ok(err instanceof PermissionError);
      assert.equal(err.requiredRole, 'admin');
      assert.match(err.message, /not an admin/);
      return true;
    },
  );
  assert.equal(relay.calls.some((call) => call.name === 'pinGroupPost'), false);
});

test('verifyPermissions:false skips the check but reports it was not verified', async () => {
  const relay = fakeRelay({ pinGroupPost: [{ data: {} }] });
  const result = await makeGroups(relay).pinPost('777', { groupID: '42', verifyPermissions: false });
  assert.equal(result.pinned, true);
  assert.equal(result.permissionVerified, false);
  assert.equal(relay.calls.some((call) => call.name === 'groupInfo'), false);
});

// ─── comments and reactions ─────────────────────────────────────────────────

test('comment() encodes the post feedback ID', async () => {
  const relay = fakeRelay({
    createComment: [{ data: { comment_create: { comment: { legacy_fbid: '555', id: 'base64' } } } }],
  });
  const result = await makeGroups(relay).comment('777', 'Nice shot!');

  assert.equal(result.commentID, '555');
  assert.equal(result.confirmed, true);

  const { variables } = relay.calls[0];
  assert.equal(Buffer.from(variables.input.feedback_id, 'base64').toString(), 'feedback:777');
  assert.equal(variables.input.message.text, 'Nice shot!');
  assert.match(variables.input.idempotence_token, /^client:[0-9a-f-]{36}$/);
  assert.match(variables.input.session_id, /^[0-9a-f-]{36}$/);
  assert.equal(variables.input.reply_comment_parent_fbid, null);
});

test('comment() encodes a reply against the parent comment', async () => {
  const relay = fakeRelay({ createComment: [{ data: {} }] });
  await makeGroups(relay).comment('777', 'Thanks!', { replyToCommentID: '555' });

  const { variables } = relay.calls[0];
  assert.equal(Buffer.from(variables.input.feedback_id, 'base64').toString(), 'feedback:777_555');
  assert.equal(Buffer.from(variables.input.reply_comment_parent_fbid, 'base64').toString(), 'comment:777_555');
  assert.equal(variables.input.reply_target_clicked, true);
});

test('comments() parses comment nodes', async () => {
  const relay = fakeRelay({
    postComments: [{
      data: {
        node: {
          comment_list: {
            edges: [
              {
                node: {
                  __typename: 'Comment',
                  legacy_fbid: '555',
                  author: { id: '999', name: 'Maria' },
                  preferred_body: { text: 'Lovely' },
                  created_time: 1700000100,
                  feedback: { reactors: { count_reduced: '4' } },
                  replies_fields: { total_count: 2 },
                },
              },
              {
                node: {
                  __typename: 'Comment',
                  legacy_fbid: '556',
                  author: { id: '998' },
                  body: { text: 'Reply' },
                  parent_comment: { id: '555' },
                },
              },
            ],
            page_info: { end_cursor: 'c2', has_next_page: false },
          },
        },
      },
    }],
  });

  const result = await makeGroups(relay).comments('777', { limit: 10 });
  assert.equal(result.comments.length, 2);
  assert.deepEqual(
    { id: result.comments[0].commentID, body: result.comments[0].body, reactions: result.comments[0].reactionCount, replies: result.comments[0].replyCount },
    { id: '555', body: 'Lovely', reactions: 4, replies: 2 },
  );
  assert.equal(result.comments[1].body, 'Reply');
  assert.equal(result.comments[1].isReply, true);
  assert.deepEqual(result.pageInfo, { endCursor: 'c2', hasNextPage: false });

  const { variables } = relay.calls[0];
  assert.equal(Buffer.from(variables.id, 'base64').toString(), 'feedback:777');
  assert.equal(variables.commentsAfterCount, 10);
});

test('deleteComment() encodes post and comment IDs', async () => {
  const relay = fakeRelay({ deleteComment: [{ data: {} }] });
  const result = await makeGroups(relay).deleteComment('777', '555');
  assert.equal(result.confirmed, true);
  assert.equal(Buffer.from(relay.calls[0].variables.input.comment_id, 'base64').toString(), 'comment:777_555');
});

test('react() maps reaction names and removes with null', async () => {
  const relay = fakeRelay({ setPostReaction: [{ data: {} }] });
  const api = makeGroups(relay);

  const liked = await api.react('777', 'like');
  assert.equal(liked.reaction, 'LIKE');
  assert.equal(relay.calls[0].variables.input.feedback_reaction_id, REACTIONS.LIKE);

  const removed = await api.react('777', null);
  assert.equal(removed.reaction, null);
  assert.equal(relay.calls[1].variables.input.feedback_reaction_id, '0');

  const raw = await api.react('777', '1635855486666999');
  assert.equal(raw.reaction, '1635855486666999');
});

test('react() rejects an unknown reaction name', async () => {
  await assert.rejects(
    makeGroups(fakeRelay()).react('777', 'SHOCKED'),
    (err) => err instanceof ValidationError && /Unknown reaction/.test(err.message),
  );
});

test('reactions() deduplicates reactors and keeps their type', async () => {
  const relay = fakeRelay({
    postReactions: [{
      data: {
        reactions: [
          { __typename: 'User', id: '1', name: 'Ana', url: 'https://facebook.com/1' },
          { __typename: 'User', id: '1', name: 'Ana' },
          { __typename: 'Page', id: '2', name: 'Aklan News' },
        ],
      },
    }],
  });
  const result = await makeGroups(relay).reactions('777', { reaction: 'LOVE' });
  assert.equal(result.users.length, 2);
  assert.deepEqual(result.users.map((user) => user.type), ['User', 'Page']);
  assert.equal(relay.calls[0].variables.reactionID, REACTIONS.LOVE);
  assert.equal(Buffer.from(relay.calls[0].variables.feedbackTargetID, 'base64').toString(), 'feedback:777');
});

// ─── membership ─────────────────────────────────────────────────────────────

test('approveJoinRequest() and declineJoinRequest() carry the right input', async () => {
  const relay = fakeRelay({
    groupInfo: groupNode(),
    approveJoinRequest: [{ data: {} }],
    declineJoinRequest: [{ data: {} }],
  });
  const api = makeGroups(relay);

  const approved = await api.approveJoinRequest('42', '999');
  assert.deepEqual({ approved: approved.approved, verified: approved.permissionVerified }, { approved: true, verified: true });
  const approveCall = relay.calls.find((call) => call.name === 'approveJoinRequest');
  assert.equal(approveCall.variables.input.group_id, '42');
  assert.equal(approveCall.variables.input.user_id, '999');
  assert.equal(approveCall.variables.input.source, 'requests_queue');

  const declined = await api.declineJoinRequest('42', '998');
  assert.equal(declined.declined, true);
  const declineCall = relay.calls.find((call) => call.name === 'declineJoinRequest');
  assert.equal(declineCall.variables.input.consequence, 'NONE');
});

test('removeMember() and blockMember() pass the delete-content flags', async () => {
  const relay = fakeRelay({ groupInfo: groupNode(), removeGroupMember: [{ data: {} }], blockGroupMember: [{ data: {} }] });
  const api = makeGroups(relay);

  await api.removeMember('42', '999', { deletePosts: true });
  const removed = relay.calls.find((call) => call.name === 'removeGroupMember');
  assert.equal(removed.variables.input.should_delete_posts, true);
  assert.equal(removed.variables.input.should_delete_comments, false);
  assert.equal(removed.variables.memberID, '999');

  await api.blockMember('42', '999', { deleteComments: true });
  const blocked = relay.calls.find((call) => call.name === 'blockGroupMember');
  assert.equal(blocked.variables.input.delete_recent_comments, true);
  assert.equal(blocked.variables.memberID, '999');
  assert.equal(blocked.variables.input.action_source, 'MEMBER_LIST');
});

test('invite() validates and forwards the user list', async () => {
  const relay = fakeRelay({ groupInfo: groupNode(), inviteToGroup: [{ data: {} }] });
  const api = makeGroups(relay);

  const result = await api.invite('42', ['999', 998]);
  assert.deepEqual(result.invited, ['999', '998']);
  assert.deepEqual(relay.calls.find((call) => call.name === 'inviteToGroup').variables.input.user_ids, ['999', '998']);

  await assert.rejects(api.invite('42', []), (err) => err instanceof ValidationError);
  await assert.rejects(api.invite('42', ['abc']), (err) => err instanceof ValidationError);
  await assert.rejects(
    api.invite('42', Array.from({ length: 101 }, (_, i) => String(1000 + i))),
    (err) => err instanceof ValidationError && /at most 100/.test(err.message),
  );
});

test('updateInfo() requires a name or description and validates types', async () => {
  const relay = fakeRelay({ groupInfo: groupNode(), updateGroupInfo: [{ data: {} }] });
  const api = makeGroups(relay);

  await assert.rejects(api.updateInfo('42', {}), (err) => err instanceof ValidationError);
  await assert.rejects(api.updateInfo('42', { name: '   ' }), (err) => err instanceof ValidationError);
  await assert.rejects(api.updateInfo('42', { description: 5 }), (err) => err instanceof ValidationError);

  const result = await api.updateInfo('42', { name: 'New name' });
  assert.equal(result.name, 'New name');
  const call = relay.calls.find((entry) => entry.name === 'updateGroupInfo');
  assert.equal(call.variables.input.name, 'New name');
  assert.equal(call.variables.input.description, null);
});

test('rules() sorts by rule position and deduplicates', async () => {
  const relay = fakeRelay({
    groupRules: [{
      data: {
        rules: [
          { __typename: 'GroupRule', id: '2', rule_position: 2, rule_title: 'Be kind', description: 'No insults' },
          { __typename: 'GroupRule', id: '1', rule_position: 1, rule_title: 'No spam' },
          { __typename: 'GroupRule', id: '1', rule_position: 1, rule_title: 'No spam' },
        ],
      },
    }],
  });
  const rules = await makeGroups(relay).rules('42');
  assert.deepEqual(rules.map((rule) => rule.ruleID), ['1', '2']);
  assert.equal(rules[0].title, 'No spam');
});

test('members() parses member nodes and honours the limit', async () => {
  const relay = fakeRelay({
    groupSearchMembers: [{
      data: {
        members: {
          edges: [
            {
              node: {
                node: { id: '999', name: 'Maria', url: 'https://facebook.com/999', profile_picture: { uri: 'https://img/999.jpg' } },
                join_status_text: { text: 'Joined 2 years ago' },
              },
            },
            { node: { node: { id: '998', name: 'Jose' } } },
          ],
        },
      },
    }],
  });

  const members = await makeGroups(relay).members('42', { limit: 1 });
  assert.equal(members.length, 1);
  assert.deepEqual(members[0], {
    userID: '999',
    name: 'Maria',
    url: 'https://facebook.com/999',
    joinedText: 'Joined 2 years ago',
    city: null,
    profilePicture: 'https://img/999.jpg',
  });

  const { variables } = relay.calls[0];
  assert.equal(variables.groupID, '42');
  assert.equal(variables.count, 1);
  assert.equal(variables.query, '');
});

test('members() validates the limit', async () => {
  const api = makeGroups(fakeRelay());
  await assert.rejects(api.members('42', { limit: 0 }), (err) => err instanceof ValidationError);
  await assert.rejects(api.members('42', { limit: 101 }), (err) => err instanceof ValidationError);
});

// ─── unsupported operations ─────────────────────────────────────────────────

test('unsupported() refuses each unimplemented operation with a reason', () => {
  const api = makeGroups(fakeRelay());
  for (const operation of Object.keys(api.UNSUPPORTED)) {
    assert.throws(
      () => api.unsupported(operation),
      (err) => {
        assert.ok(err instanceof NotSupportedError);
        assert.equal(err.operation, operation);
        assert.ok(err.reason && err.reason.length > 10, `${operation} must explain why`);
        assert.equal(err.code, 'FB_NOT_SUPPORTED');
        return true;
      },
    );
  }
});

test('unsupported() rejects an unknown operation name', () => {
  assert.throws(
    () => makeGroups(fakeRelay()).unsupported('teleportMembers'),
    (err) => err instanceof ValidationError,
  );
});

test('the documented unsupported list covers every gap Facebook leaves open', () => {
  const api = makeGroups(fakeRelay());
  for (const operation of ['assignModerator', 'removeModerator', 'banList', 'lockComments', 'reportedPosts', 'pendingPosts', 'membershipQuestions']) {
    assert.ok(operation in api.UNSUPPORTED, `${operation} must be documented as unsupported`);
  }
});

test('resolveReaction and parseCount are pure helpers', () => {
  assert.equal(resolveReaction('care'), '613557422527858');
  assert.equal(resolveReaction(undefined), '0');
  assert.equal(parseCount('1.2M members'), 1200000);
  assert.equal(parseCount('n/a'), null);
});

// ─── end-to-end through the real Relay client ───────────────────────────────

test('groups run end-to-end through the Relay client and a mocked HTTP layer', async () => {
  const { createGroupsAPI: create } = require('../src/groups');
  const requests = [];

  const httpClient = {
    async get(url) {
      return { data: `<html>"group_total_members_info_text":"2,100 members"</html>` };
    },
    async post(url, body) {
      const form = new URLSearchParams(body);
      requests.push({ url, form, docID: form.get('doc_id') });

      if (form.get('doc_id') === '28847195208215631') {
        return {
          status: 200,
          data: 'for (;;); ' + JSON.stringify({
            data: {
              group: {
                __typename: 'Group',
                id: '42',
                name: 'Kalibo Photographers',
                viewer_join_state: 'MEMBER',
                if_viewer_can_see_admin_home: true,
              },
            },
          }),
        };
      }
      if (form.get('doc_id') === '37987594904187885') {
        return { status: 200, data: '{"data":{}}' };
      }
      if (form.get('doc_id') === '28480720511586210') {
        return { status: 200, data: JSON.stringify({ data: { story_create: { post_id: '777' } } }) };
      }
      return { status: 200, data: '{"data":{}}' };
    },
  };

  const groups = create({
    session: { data: { userID: '100000000000001', dtsg: 'd', siteData: 'lsd' } },
    httpClient,
    logger: { debug() {}, warn() {}, error() {} },
  });

  const info = await groups.info('42');
  assert.equal(info.name, 'Kalibo Photographers');
  assert.equal(info.memberCount, 2100);
  assert.equal(info.isAdmin, true);

  const created = await groups.createPost('42', 'Hello from Kaisha FCA');
  assert.equal(created.postID, '777');
  assert.equal(created.confirmed, true);

  const createCall = requests.find((request) => request.docID === '28480720511586210');
  assert.equal(createCall.url, 'https://www.facebook.com/api/graphql/');
  const variables = JSON.parse(createCall.form.get('variables'));
  assert.equal(variables.input.message.text, 'Hello from Kaisha FCA');
  assert.equal(variables.input.audience.to_id, '42');
  assert.equal(createCall.form.get('lsd'), 'lsd');
  assert.equal(createCall.form.get('fb_api_req_friendly_name'), 'ComposerStoryCreateMutation');
});

test('an empty GraphQL payload surfaces as an error rather than success', async () => {
  const { createGroupsAPI: create } = require('../src/groups');
  const groups = create({
    session: { data: { userID: '1', dtsg: 'd', siteData: 'l' } },
    httpClient: {
      async get() { return { data: '' }; },
      async post() { return { status: 200, data: '{}' }; },
    },
    logger: { debug() {}, warn() {}, error() {} },
  });

  await assert.rejects(
    groups.info('42'),
    (err) => err instanceof GraphQLRequestError && /empty payload/.test(err.message),
  );
});

// ─── profile bio and timeline posts ──────────────────────────────────────────

test('setBio() sends the bio mutation, enforces 101 characters and never claims verification', async () => {
  const relay = fakeRelay();
  const groups = makeGroups(relay);

  const result = await groups.setBio('  Kalibo · building bots  ');
  assert.deepEqual(result, { bio: 'Kalibo · building bots', confirmed: true });
  assert.equal(relay.calls[0].name, 'setProfileBio');
  assert.equal(relay.calls[0].variables.input.bio, 'Kalibo · building bots');
  assert.equal(relay.calls[0].variables.input.publish_bio_feed_story, false);
  assert.equal(relay.calls[0].variables.input.actor_id, '100000000000001');

  await assert.rejects(groups.setBio('x'.repeat(102)), /101 characters/);
  await assert.rejects(groups.setBio(null), /must be a string/);
});

test('createTimelinePost() parses the story, stays unconfirmed without a URL, and validates the audience', async () => {
  const storyReply = [{
    data: {
      story_create: {
        post_id: '1234567890',
        story: { url: 'https://www.facebook.com/permalink.php?story_fbid=1234567890&id=1' },
      },
    },
  }];
  const relay = fakeRelay({ createProfilePost: storyReply });
  const groups = makeGroups(relay);

  const result = await groups.createTimelinePost('hello timeline', { baseState: 2 });
  assert.equal(result.postID, '1234567890');
  assert.equal(result.confirmed, true);
  assert.match(result.url, /permalink\.php/);
  assert.equal(relay.calls[0].name, 'createProfilePost');
  const vars = relay.calls[0].variables;
  assert.equal(vars.renderLocation, 'timeline');
  assert.equal(vars.isTimeline, true);
  assert.equal(vars.isGroup, false);
  assert.equal(vars.input.composed_text.blocks[0], 'hello timeline');
  assert.equal(vars.input.audience.privacy.base_state, '2');

  const emptyRelay = fakeRelay({ createProfilePost: [{ data: {} }] });
  const empty = await makeGroups(emptyRelay).createTimelinePost('nothing', {});
  assert.deepEqual(empty, { postID: null, body: 'nothing', url: null, confirmed: false });

  await assert.rejects(groups.createTimelinePost(''), /message/);
  await assert.rejects(groups.createTimelinePost('x', { baseState: 9 }), /baseState/);
});
