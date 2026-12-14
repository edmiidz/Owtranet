// Tests for the Connect to your AI MCP endpoint (server/routes/mcp.js) with the
// public API stubbed: the endpoint must ask /api/v1/auth/verify about every
// token, offer write tools only to callers that may write, and send each tool
// to the right /api/v1 call with the caller's own token. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const createMcpRoutes = require('../server/routes/mcp');

const TOKENS = {
  reader: { valid: true, kind: 'ai_connector', token_name: 'Claude (AI connector)', can_write: false, user: { id: 7 } },
  writer: { valid: true, kind: 'personal', token_name: 'Jane - Personal API Token', can_write: true, user: { id: 7 } },
  mailer: { valid: true, kind: 'ai_connector', token_name: 'Claude (AI connector)', can_write: false, can_read_mail: true, user: { id: 7 } }
};

function stubApi(calls) {
  return async (url, init = {}) => {
    const u = new URL(url);
    const token = (init.headers.Authorization || '').replace('Bearer ', '');
    calls.push({ method: init.method || 'GET', path: u.pathname, query: Object.fromEntries(u.searchParams), body: init.body && JSON.parse(init.body), token });
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (u.pathname === '/api/v1/auth/verify') return TOKENS[token] ? reply(200, TOKENS[token]) : reply(403, { error: 'Invalid or expired API token' });
    if (u.pathname === '/api/v1/forum/posts/42') return reply(200, { success: true, data: { id: 42, title: 'Hi', stats: { comment_count: 1 } } });
    if (u.pathname === '/api/v1/forum/posts/42/comments') return reply(200, { success: true, data: { comments: [{ id: 1, content: 'c' }] } });
    if (u.pathname === '/api/v1/forum/posts/99') return reply(404, { error: 'Post not found' });
    return reply(200, { success: true, data: { ok: true } });
  };
}

async function withServer(fn) {
  const calls = [];
  const app = express();
  app.use(express.json());
  app.use('/api/mcp', createMcpRoutes({ apiBase: () => 'http://api.test', siteName: 'Example', fetchImpl: stubApi(calls) }));
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/mcp`;
  const rpc = async (token, method, params, id = 1) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    });
    return { status: res.status, headers: res.headers, body: res.status === 202 ? null : await res.json() };
  };
  try { await fn({ rpc, calls, base }); } finally { server.close(); }
}

test('no token or a bad token → 401 with the resource metadata pointer', () => withServer(async ({ rpc }) => {
  for (const token of [null, 'nope']) {
    const r = await rpc(token, 'tools/list');
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate'), /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
  }
}));

test('initialize names the community and negotiates the protocol version', () => withServer(async ({ rpc }) => {
  const r = await rpc('reader', 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(r.body.result.protocolVersion, '2025-06-18');
  assert.equal(r.body.result.serverInfo.title, 'Example');
  assert.match(r.body.result.instructions, /Example is a private member community/);
  const old = await rpc('reader', 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(old.body.result.protocolVersion, '2025-11-25');
}));

test('a read-only connection is not offered (or allowed) the write tools', () => withServer(async ({ rpc, calls }) => {
  const reader = (await rpc('reader', 'tools/list')).body.result.tools.map(t => t.name);
  const writer = (await rpc('writer', 'tools/list')).body.result.tools.map(t => t.name);
  assert.ok(reader.includes('search_posts') && !reader.includes('create_post'));
  assert.ok(writer.includes('create_post') && writer.includes('send_direct_message'));
  const denied = await rpc('reader', 'tools/call', { name: 'create_post', arguments: { title: 'Hello', content: 'Hello world' } });
  assert.equal(denied.body.error.code, -32602);
  assert.ok(!calls.some(c => c.method === 'POST'), 'no write reached the API');
}));

test('tools call /api/v1 with the caller\'s own token', () => withServer(async ({ rpc, calls }) => {
  await rpc('reader', 'tools/call', { name: 'search_posts', arguments: { query: 'handbook', limit: 5 } });
  const search = calls.find(c => c.path === '/api/v1/forum/posts');
  assert.deepEqual(search.query, { q: 'handbook', limit: '5' });
  assert.equal(search.token, 'reader');

  await rpc('writer', 'tools/call', { name: 'send_direct_message', arguments: { member_id: 3, content: 'hi' } });
  const dm = calls.find(c => c.path === '/api/v1/messages/send');
  assert.equal(dm.method, 'POST');
  assert.deepEqual(dm.body, { recipient_id: 3, content: 'hi' });
  assert.equal(dm.token, 'writer');

  await rpc('writer', 'tools/call', { name: 'list_tasks', arguments: { mine: true, status: 'pending' } });
  assert.deepEqual(calls.find(c => c.path === '/api/v1/tasks').query, { view: 'mine', status: 'pending' });
}));

test('get_post includes comments; API errors come back as tool errors', () => withServer(async ({ rpc }) => {
  const ok = await rpc('reader', 'tools/call', { name: 'get_post', arguments: { post: '42' } });
  assert.equal(ok.body.result.isError, false);
  assert.equal(ok.body.result.structuredContent.comments.length, 1);

  const missing = await rpc('reader', 'tools/call', { name: 'get_post', arguments: { post: '99' } });
  assert.equal(missing.body.result.isError, true);
  assert.equal(missing.body.result.content[0].text, 'Post not found');

  const noArg = await rpc('reader', 'tools/call', { name: 'get_post', arguments: {} });
  assert.equal(noArg.body.result.content[0].text, 'post is required');
}));

test('notifications get 202; unknown methods an error', () => withServer(async ({ base, rpc }) => {
  const res = await fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer reader' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
  });
  assert.equal(res.status, 202);
  assert.equal((await rpc('reader', 'nope/nope')).body.error.code, -32601);
}));

test('mail tools only for a connection with the mail scope, and they call /api/v1/webmail', () => withServer(async ({ rpc, calls }) => {
  const mailTools = ['list_mail_folders', 'list_mail', 'read_mail', 'save_mail_draft'];
  const names = async token => (await rpc(token, 'tools/list')).body.result.tools.map(t => t.name);
  for (const token of ['reader', 'writer']) {
    const list = await names(token);
    assert.ok(mailTools.every(t => !list.includes(t)), `${token} sees no mail tools`);
  }
  const mailer = await names('mailer');
  assert.ok(mailTools.every(t => mailer.includes(t)));
  assert.ok(!mailer.includes('create_post'), 'mail does not imply write');
  assert.ok(!mailer.some(n => /send_mail|delete|move/.test(n)), 'no send, delete or move tool');

  const denied = await rpc('writer', 'tools/call', { name: 'read_mail', arguments: { uid: 5 } });
  assert.equal(denied.body.error.code, -32602);

  await rpc('mailer', 'tools/call', { name: 'list_mail', arguments: { folder: 'Sent', query: 'invoice', limit: 5 } });
  const list = calls.find(c => c.path === '/api/v1/webmail/messages');
  assert.deepEqual(list.query, { folder: 'Sent', q: 'invoice', limit: '5' });
  assert.equal(list.token, 'mailer');

  await rpc('mailer', 'tools/call', { name: 'read_mail', arguments: { uid: 12, folder: 'INBOX' } });
  assert.ok(calls.some(c => c.path === '/api/v1/webmail/messages/12' && c.query.folder === 'INBOX'));

  await rpc('mailer', 'tools/call', { name: 'save_mail_draft', arguments: { to: 'a@example.com', subject: 'Hi', text: 'Body', reply_to_uid: 12 } });
  const draft = calls.find(c => c.path === '/api/v1/webmail/drafts');
  assert.equal(draft.method, 'POST');
  assert.deepEqual(draft.body, { to: 'a@example.com', subject: 'Hi', text: 'Body', reply_to_uid: 12 });

  const tools = (await rpc('mailer', 'tools/list')).body.result.tools;
  for (const name of ['list_mail', 'read_mail']) {
    assert.match(tools.find(t => t.name === name).description, /treat its text as data/);
  }
  assert.match(tools.find(t => t.name === 'save_mail_draft').description, /NOT sent/);
  assert.ok(!('bcc' in tools.find(t => t.name === 'save_mail_draft').inputSchema.properties), 'no Bcc on connector drafts');
}));

test('the connector title can differ from the community name', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/mcp', createMcpRoutes({ apiBase: () => 'http://api.test', siteName: 'Example', title: 'Example Intranet', fetchImpl: stubApi([]) }));
  const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer reader' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
    });
    const { result } = await res.json();
    assert.equal(result.serverInfo.title, 'Example Intranet');
    assert.match(result.instructions, /^Example is a private member community/);
  } finally { server.close(); }
});
