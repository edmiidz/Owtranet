// Run by access-test.sh against its synthetic accounts and disposable database.
const test = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

const base = 'http://127.0.0.1:' + Number(process.env.TEST_PORT);
const members = { author: 11, granted: 12, other: 13, coed: 14, admin: 15 };
const sessions = Object.fromEntries(Object.entries(members).map(([name, userId]) => [
  name, jwt.sign({ userId, intranet_username: name, role: name === 'admin' ? 'admin' : 'user' }, process.env.TEST_JWT_SECRET)
]));

async function request(path, member, { api = false, method = 'GET', body, status = 200 } = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { Authorization: 'Bearer ' + (api ? 'access-test-' + member : sessions[member]), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.json();
  assert.equal(response.status, status, method + ' ' + path + ' as ' + member + ' ' + JSON.stringify(result).slice(0, 160));
  return result;
}

function fixtureIds(rows) {
  return rows.map(row => row.id).filter(id => id >= 101 && id <= 104).sort();
}

for (const [member, expected] of Object.entries({
  author: [101, 102, 103, 104], admin: [101, 104], other: [101, 104], coed: [101, 102, 104], granted: [101, 103, 104]
})) {
  test(member + ' sees a consistent audience in the forum, directory, search and API', async () => {
    const privateContact = member === 'author' || member === 'admin';
    const profile = await request('/api/users/author', member);
    assert.deepEqual(fixtureIds(profile.posts), expected);
    assert.equal(Object.hasOwn(profile, 'email'), privateContact);
    assert.equal(Object.hasOwn(profile, 'email_notification_mode'), privateContact);
    const contact = (await request('/api/v1/members/11', member, { api: true })).data;
    assert.equal(contact.email, privateContact ? 'author@example.com' : 'author@work.example.com');
    assert.equal(contact.telephone, privateContact ? '555-0100' : null);
    const matched = (await request('/api/v1/members?q=author%40example.com', member, { api: true })).data;
    assert.equal(matched.total, privateContact ? 1 : 0);
    assert.deepEqual(fixtureIds((await request('/api/posts', member)).posts), expected);
    assert.deepEqual(fixtureIds((await request('/api/search?type=posts', member)).posts), expected);
    assert.deepEqual(fixtureIds((await request('/api/v1/forum/posts', member, { api: true })).data.posts), expected);
    const searched = await request('/api/search?type=comments&q=Ordinary', member);
    assert.deepEqual(searched.comments.map(row => row.post_id).sort(), expected.filter(id => id !== 104));
    const wiki = await request('/api/wiki-links/lookup', member, {
      method: 'POST', body: { titles: ['Author only', 'Everyone'] }
    });
    assert.equal(wiki.links['Author only'].exists, expected.includes(102));
    assert.equal(wiki.links.Everyone.exists, true);
    const status = expected.includes(102) ? 200 : 404;
    await request('/api/posts/author-102', member, { status });
    await request('/api/v1/forum/posts/author-102', member, { api: true, status });
    await request('/api/v1/forum/posts/102/comments', member, { api: true, status });
    await request('/api/v1/comments/302', member, { api: true, status });
    await request('/api/posts/102/revisions/1', member, { status });
    await request('/api/v1/forum/posts/102/revisions', member, { api: true, status });
  });
}

test('a current member can reply to and edit a group message', async () => {
  const path = '/api/group-chat/201/messages';
  const created = await request(path, 'granted', {
    method: 'POST', status: 201, body: { content: 'Thanks for the update', reply_to_id: 401 }
  });
  const edited = await request(path + '/' + created.messageId, 'granted', {
    method: 'PUT', body: { content: 'Thanks for the team update' }
  });
  assert.equal(edited.data.is_edited, true);
  const messages = await request(path, 'author');
  const historical = messages.find(row => row.id === 405);
  assert.equal(historical.reply_to_id, null);
  assert.equal(historical.reply_to_content, null);
  assert.equal(historical.reply_to_sender_name, null);
  const reply = messages.find(row => row.id === created.messageId);
  assert.equal(reply.reply_to_id, 401);
  assert.equal(reply.reply_to_content, 'First team message');
  const api = await request('/api/v1/group-chat/fixture-team/messages', 'granted', { api: true });
  assert.equal(api.data.messages.find(row => row.id === created.messageId).reply_to_id, 401);
  assert.equal(api.data.messages.find(row => row.id === 405).reply_to_id, null);
});

test('a former member cannot open the private group or edit their earlier message', async () => {
  const path = '/api/group-chat/201/messages';
  await request(path, 'other', { status: 403 });
  await request('/api/v1/group-chat/fixture-team/messages', 'other', { api: true, status: 403 });
  await request(path + '/402', 'other', { method: 'PUT', body: { content: 'Revised text' }, status: 403 });
  assert.equal((await request(path, 'author')).find(row => row.id === 402).content, 'Message from a former member');
});

test('forum interactions require current access to the parent post', async () => {
  await request('/api/posts/102/comments', 'other', { method: 'POST', body: { content: 'Ordinary comment' }, status: 404 });
  await request('/api/likes', 'other', { method: 'POST', body: { type: 'comment', id: 302, value: 1 }, status: 404 });
  await request('/api/likes', 'coed', { method: 'POST', body: { type: 'comment', id: 302, value: 1 } });
});

test('notification navigation follows current group membership and post access', async () => {
  const viewerNotifications = await request('/api/notifications', 'other');
  assert.deepEqual(viewerNotifications.map(row => row.title), ['Public forum update']);
  assert.equal((await request('/api/mobile/counts', 'other')).unread_notifications, 1);
  const teamNotifications = await request('/api/notifications', 'granted');
  assert.deepEqual(teamNotifications.map(row => row.title), ['Visible team update']);
});
