import test from 'node:test';
import assert from 'node:assert/strict';
import { openClient, startLoopback } from './support/loopback.js';

async function contractFixture(t, mode = 'stdio') {
  const replies = [];
  const calls = [];
  const origin = await startLoopback(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url, 'http://127.0.0.1');
    calls.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    const reply = replies.shift() ?? {};
    res.writeHead(reply.httpStatus ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
  const { client } = await openClient(t, { mode, origin });
  return { client, replies, calls };
}

test('invalid calls across all five tool schemas stop before the webmail API', async t => {
  const { client, calls } = await contractFixture(t);
  for (const [name, args] of [
    ['list_mailboxes', { mailbox: 'INBOX' }],
    ['list_messages', { mailbox: ' ' }], ['list_messages', { limit: '1' }],
    ['list_messages', { limit: 0 }], ['list_messages', { limit: 201 }],
    ['list_messages', { limit: 1.5 }], ['list_messages', { offset: 2 }],
    ['list_messages', { page: 'true' }], ['list_messages', { cursor: '' }],
    ['search_messages', { query: 'notes', cursor: 'x'.repeat(129) }],
    ['search_messages', {}], ['search_messages', { query: '   ' }],
    ['search_messages', { query: 'notes', limit: 201 }],
    ['get_message', {}], ['get_message', { uid: 0 }], ['get_message', { uid: 4294967296 }],
    ['get_message', { uid: '2' }], ['get_message', { uid: 7, mailbox: null }],
    ['create_draft', { to: ['member@example.test'] }], ['create_draft', { subject: 'Two\nlines' }],
    ['create_draft', { text: 'memo', send: true }], ['nonexistent_tool', {}]
  ]) {
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /Invalid arguments|Unknown webmail tool/);
  }
  assert.equal(calls.length, 0);
});

test('limit bounds, mailbox paths, and UID bounds round-trip through the tool calls', async t => {
  const { client, calls, replies } = await contractFixture(t);
  const folder = 'Archive/Field Notes & Receipts';
  for (const [name, args, query] of [
    ['list_messages', {}, { mailbox: 'INBOX', limit: '50' }],
    ['list_messages', { mailbox: folder, limit: 1 }, { mailbox: folder, limit: '1' }],
    ['search_messages', { query: 'quiet & bright', limit: 200, mailbox: folder },
      { q: 'quiet & bright', mailbox: folder, limit: '200' }],
    ['search_messages', { query: 'notes' }, { q: 'notes', mailbox: 'INBOX', limit: '50' }]
  ]) {
    const row = { uid: 4294967295, subject: 'Fixture', text: '', html: '', attachments: [{ placeholder: true }] };
    replies.push({ emails: [row] });
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(JSON.parse(result.content[0].text), [{ ...row, mailbox: query.mailbox }]);
    const last = calls.at(-1);
    assert.equal(last.path, name === 'list_messages' ? '/api/webmail/inbox' : '/api/webmail/search');
    assert.deepEqual(last.query, query);
  }

  const attachment = { contentType: 'text/plain', filename: 'notes.txt', size: 2 };
  const message = { uid: 4294967295, text: 'Message body', html: '', attachments: [attachment] };
  replies.push({ email: { ...message, attachments: [{ ...attachment, content: { type: 'Buffer', data: [65, 66] } }] } });
  const result = await client.callTool({ name: 'get_message', arguments: { uid: message.uid, mailbox: folder } });
  assert.deepEqual(JSON.parse(result.content[0].text), { ...message, mailbox: folder });
  assert.equal(calls.at(-1).path, '/api/webmail/emails/4294967295');
  assert.deepEqual(calls.at(-1).query, { mailbox: folder, attachments: 'metadata' });

  for (const args of [{}, { subject: 'Fixture', text: 'Two\nlines.' }]) {
    const receipt = { message: 'Draft saved successfully', draftId: 'synthetic-draft' };
    replies.push(receipt);
    const draft = await client.callTool({ name: 'create_draft', arguments: args });
    assert.deepEqual(JSON.parse(draft.content[0].text), receipt);
    assert.equal(calls.at(-1).method, 'POST');
    assert.equal(calls.at(-1).path, '/api/webmail/draft');
    assert.deepEqual(JSON.parse(calls.at(-1).body), args);
  }
});

test('unexpected 2xx webmail shapes yield tool errors, including uncertain draft receipts', async t => {
  const { client, replies } = await contractFixture(t);
  for (const [name, args, reply, expected] of [
    ['list_mailboxes', {}, { mailboxes: [{ name: 'Archive', path: 'Archive', flags: [], children: [{}] }] }, /folder tree/],
    ['list_messages', {}, { emails: {} }, /message list/],
    ['list_messages', { limit: 1 }, { emails: [{ uid: 1 }, { uid: 2 }] }, /limit/],
    ['search_messages', { query: 'notes' }, { emails: [null] }, /UID/],
    ['get_message', { uid: 1 }, {}, /UID/],
    ['list_messages', {}, { emails: [{ uid: 7, text: 'unexpected body', html: '', attachments: [] }] }, /body fields/],
    ['get_message', { uid: 1 }, { email: { uid: 2, text: '', html: '', attachments: [] } }, /different message UID/],
    ['get_message', { uid: 1 }, { email: { uid: 1 } }, /body fields/],
    ['get_message', { uid: 1 }, { email: { uid: 1, text: '', html: '', attachments: [null] } }, /attachment list/],
    ['create_draft', {}, { message: 'Fixture' }, /Check the Drafts folder before retrying/]
  ]) {
    replies.push(reply);
    const result = await client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, expected);
  }
});

for (const mode of ['stdio', 'http']) {
  test(`${mode} paged list and search preserve mailbox references and report the end`, async t => {
    const { client, calls, replies } = await contractFixture(t, mode);
    const mailbox = 'Archive/Filed';
    const cursor = 'opaque-page-2';
    const row = { uid: 31, text: '', html: '', attachments: [] };
    for (const [name, toolArgs, apiQuery] of [
      ['list_messages', {}, {}],
      ['search_messages', { query: 'café + notes' }, { q: 'café + notes' }]
    ]) {
      const args = { ...toolArgs, mailbox, limit: 1 };
      const expectedQuery = { ...apiQuery, mailbox, limit: '1' };
      replies.push({ emails: [row], nextCursor: cursor });
      const first = await client.callTool({ name, arguments: { ...args, page: true } });
      assert.ok(!first.isError, first.content[0].text);
      assert.deepEqual(JSON.parse(first.content[0].text), { emails: [{ ...row, mailbox }], nextCursor: cursor });
      assert.deepEqual(calls.at(-1).query, { ...expectedQuery, page: 'true' });

      replies.push({ emails: [{ ...row, uid: 10 }], nextCursor: null });
      const second = await client.callTool({ name, arguments: { ...args, cursor } });
      assert.ok(!second.isError, second.content[0].text);
      assert.deepEqual(JSON.parse(second.content[0].text), { emails: [{ ...row, uid: 10, mailbox }], nextCursor: null });
      assert.deepEqual(calls.at(-1).query, { ...expectedQuery, page: 'true', cursor });

      replies.push({ emails: [row] });
      const legacy = await client.callTool({ name, arguments: { ...args, page: false } });
      assert.deepEqual(JSON.parse(legacy.content[0].text), [{ ...row, mailbox }]);
      assert.deepEqual(calls.at(-1).query, expectedQuery);
    }
  });
}

test('paged calls explain an old API, unusable continuation, and invalidated mailbox sequence', async t => {
  const { client, replies, calls } = await contractFixture(t);
  for (const [reply, expected] of [
    [{ emails: [] }, /pagination is unavailable.*upgrade/i],
    [{ emails: [], nextCursor: ' ' }, /invalid continuation cursor/i],
    [{ emails: [], nextCursor: 'same' }, /invalid continuation cursor/i],
    [{ httpStatus: 400 }, /same folder and search/i],
    [{ httpStatus: 409 }, /mailbox has changed.*restart.*first page/i]
  ]) {
    replies.push(reply);
    const result = await client.callTool({ name: 'list_messages', arguments: { cursor: 'same' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, expected);
  }
  assert.equal(calls.length, 5);
});
