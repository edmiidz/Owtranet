import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOSTED_SECRET, isolatedPackage, openClient, startLoopback } from './support/loopback.js';

const jsonHeaders = {
  Authorization: `Bearer ${HOSTED_SECRET}`,
  Accept: 'application/json, text/event-stream',
  'Content-Type': 'application/json'
};
const listMailboxes = { name: 'list_mailboxes', arguments: {} };
const createDraft = { name: 'create_draft', arguments: { subject: 'fixture draft' } };

function errorText(result) {
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return result.content[0].text;
}

function waitForEvent(emitter, name) {
  return once(emitter, name, { signal: AbortSignal.timeout(5000) });
}

for (const mode of ['stdio', 'http']) {
  test(`${mode} returns safe upstream errors and recovers on the same client`, async t => {
    let reply;
    const routes = [];
    const origin = await startLoopback(t, (req, res) => {
      routes.push([req.method, req.url]);
      reply(res);
    });
    const { client } = await openClient(t, { mode, origin });
    const privateText = 'fixture-private-diagnostic';
    for (const status of [401, 403, 404, 429, 502]) {
      reply = res => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: privateText, details: privateText }));
      };
      const message = errorText(await client.callTool(listMailboxes));
      assert.match(message, new RegExp(`HTTP ${status}`));
      assert.ok(!message.includes(privateText));
      if (status === 401 || status === 403) {
        assert.match(message, mode === 'stdio' ? /npm run login/i : /service credential/i);
      }
    }

    reply = res => res.end(privateText);
    const malformed = errorText(await client.callTool(createDraft));
    assert.match(malformed, /invalid JSON/i);
    assert.match(malformed, /check the Drafts folder before retrying/i);
    assert.ok(!malformed.includes(privateText));

    reply = res => res.destroy();
    const disconnected = errorText(await client.callTool(createDraft));
    assert.match(disconnected, /connection failed/i);
    assert.match(disconnected, /check the Drafts folder before retrying/i);

    reply = res => {
      res.writeHead(307, { Location: '/fixture-destination' });
      res.end();
    };
    assert.match(errorText(await client.callTool(createDraft)), /redirect.*HTTP 307/i);

    reply = res => res.end(JSON.stringify({ mailboxes: [] }));
    assert.deepEqual(JSON.parse((await client.callTool(listMailboxes)).content[0].text), []);
    assert.deepEqual(routes.filter(([method]) => method === 'POST'), [
      ['POST', '/api/webmail/draft'], ['POST', '/api/webmail/draft'], ['POST', '/api/webmail/draft']
    ]);
    assert.ok(!routes.some(([, url]) => url === '/fixture-destination'));
  });

  test(`${mode} times out before headers and during a partial response body`, async t => {
    const replies = new EventEmitter();
    let startBody = false;
    const origin = await startLoopback(t, (req, res) => {
      if (startBody) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"mailboxes":');
      }
      res.once('close', () => replies.emit('closed', res.writableFinished));
    });
    const { client } = await openClient(t, {
      mode, origin, env: { MCP_WEBMAIL_TIMEOUT_MS: '350' }
    });
    for (const body of [false, true]) {
      startBody = body;
      const closed = waitForEvent(replies, 'closed');
      const call = client.callTool(listMailboxes, undefined, { timeout: 4000 });
      const [result, [finished]] = await Promise.all([call, closed]);
      assert.match(errorText(result), /timed out after 350 ms/i);
      assert.equal(finished, false);
    }
  });
}

test('stdio MCP cancellation stops the upstream response', async t => {
  const replies = new EventEmitter();
  const origin = await startLoopback(t, (req, res) => {
    res.write('{"mailboxes":');
    replies.emit('started', res);
  });
  const { client } = await openClient(t, { mode: 'stdio', origin });
  const controller = new AbortController();
  const started = waitForEvent(replies, 'started');
  const outcome = assert.rejects(
    client.callTool(listMailboxes, undefined, { signal: controller.signal }),
    /cancel/i
  );
  const [upstreamResponse] = await started;
  const closed = waitForEvent(upstreamResponse, 'close');
  controller.abort(new Error('fixture cancelled'));
  await Promise.all([outcome, closed]);
  assert.equal(upstreamResponse.writableFinished, false);
  assert.ok((await client.listTools()).tools.length > 0);
});

test('disconnecting an in-flight HTTP POST stops only its own upstream call', async t => {
  const replies = new EventEmitter();
  const origin = await startLoopback(t, (req, res) => {
    if (req.url === '/api/webmail/mailboxes') {
      res.write('{"mailboxes":');
      replies.emit('mailboxes', res);
    } else {
      replies.emit('messages', res);
    }
  });
  const { client, url } = await openClient(t, { mode: 'http', origin });
  // Stateless clients can legitimately choose the same JSON-RPC request ID.
  const post = (params, signal) => fetch(url, {
    method: 'POST', headers: jsonHeaders, signal,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params })
  });
  const controller = new AbortController();
  const started = waitForEvent(replies, 'mailboxes');
  const outcome = assert.rejects(post(listMailboxes, controller.signal), { name: 'AbortError' });
  const [upstreamResponse] = await started;
  const closed = waitForEvent(upstreamResponse, 'close');
  const otherStarted = waitForEvent(replies, 'messages');
  const otherResponse = post({ name: 'list_messages', arguments: {} }, AbortSignal.timeout(5000));
  const [otherUpstream] = await otherStarted;

  controller.abort();
  await Promise.all([outcome, closed]);
  assert.equal(upstreamResponse.writableFinished, false);
  otherUpstream.end(JSON.stringify({ emails: [] }));
  const rpc = await (await otherResponse).json();
  assert.equal(rpc.id, 2);
  assert.deepEqual(JSON.parse(rpc.result.content[0].text), []);
  assert.ok((await client.listTools()).tools.length > 0);
});

test('hosted endpoint exposes GET health and JSON-only authenticated MCP POSTs', async t => {
  let calls = 0;
  const origin = await startLoopback(t, (_req, res) => {
    calls++;
    res.end();
  });
  const { url } = await openClient(t, { mode: 'http', origin });
  assert.equal((await (await fetch(`${url}/health`)).json()).ok, true);
  const list = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/list' });
  for (const headers of [{}, { Authorization: HOSTED_SECRET }]) {
    const unauthorized = await fetch(url, { method: 'POST', headers, body: list });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get('WWW-Authenticate'), 'Bearer');
    await unauthorized.text();
  }
  const get = await fetch(url, { headers: jsonHeaders });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('Allow'), 'POST');
  await get.text();
  const malformed = await fetch(url, { method: 'POST', headers: jsonHeaders, body: '{' });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, -32700);
  const oversized = await fetch(url, { method: 'POST', headers: jsonHeaders, body: ' '.repeat(1_000_001) });
  assert.equal(oversized.status, 413);
  await oversized.text();
  const valid = await fetch(url, { method: 'POST', headers: jsonHeaders, body: list });
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).id, 42);
  assert.equal(calls, 0);
});

test('hosted startup requires its own independent API credential', t => {
  const { cwd, home } = isolatedPackage(t);
  // A colocated Owtranet .env must never supply a credential to the MCP worker.
  writeFileSync(path.join(home, '.env'), 'MCP_WEBMAIL_API_TOKEN=fixture-credential-only-in-parent-not-in-worker\n');
  for (const token of ['', 'short', HOSTED_SECRET, HOSTED_SECRET + ' ']) {
    const child = spawnSync(process.execPath, ['http.js'], {
      cwd,
      env: {
        HOME: home,
        MCP_WEBMAIL_PORT: '0',
        MCP_WEBMAIL_SECRET: HOSTED_SECRET,
        ...(token && { MCP_WEBMAIL_API_TOKEN: token })
      },
      encoding: 'utf8',
      timeout: 4000
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, /separate MCP_WEBMAIL_API_TOKEN/);
    assert.ok(!child.stderr.includes(HOSTED_SECRET));
  }
});
