// Run with root + mcp-webmail dependencies installed and an explicit local
// scratch MySQL port: OWTRANET_MCP_TEST_PORT=3306 node --test test/app-service.integration.js
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { HOSTED_API_TOKEN, openClient } from './support/loopback.js';

async function startApp(t, database, env) {
  const home = await mkdtemp(path.join(tmpdir(), 'owt-mcp-app-'));
  const fixture = fileURLToPath(new URL('./support/owtranet-app.cjs', import.meta.url));
  const child = fork(fixture, ['--scratch-app'], {
    cwd: home,
    env: {
      ...env, HOME: home, USERPROFILE: home, NODE_ENV: 'test',
      DB_NAME: database, JWT_SECRET: randomBytes(32).toString('hex'),
      MCP_WEBMAIL_API_TOKEN: HOSTED_API_TOKEN, MCP_WEBMAIL_USER_ID: '11', MCP_WEBMAIL_ACCOUNT_ID: '101',
      DEFAULT_EMAIL_PROVIDER: 'self_hosted'
    },
    execArgv: [], silent: true
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  child.stdout.resume();
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', part => { errors = (errors + part).slice(-2000); });
  const [{ port }] = await Promise.race([
    once(child, 'message', { signal: AbortSignal.timeout(15000) }),
    closed.then(([code]) => { throw new Error(`Owtranet startup exited ${code}: ${errors}`); })
  ]);
  return `http://127.0.0.1:${port}`;
}

test('hosted mailbox binding in real Owtranet and MySQL', { timeout: 45000 }, async t => {
  const port = Number(process.env.OWTRANET_MCP_TEST_PORT);
  assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535,
    'Set OWTRANET_MCP_TEST_PORT to the TCP port of a local scratch MySQL server.');
  const env = {
    DB_HOST: '127.0.0.1', DB_PORT: String(port),
    DB_USER: process.env.DB_USER || 'root', DB_PASSWORD: process.env.DB_PASSWORD || ''
  };
  const db = await mysql.createConnection({
    host: env.DB_HOST, port, user: env.DB_USER, password: env.DB_PASSWORD, multipleStatements: true
  });
  const database = 'owt_test_mcp_' + randomBytes(10).toString('hex');
  try {
    await db.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [database]);
  } catch (error) {
    await db.end();
    throw error;
  }
  t.after(async () => {
    try { await db.query('DROP DATABASE ??', [database]); } finally { await db.end(); }
  });
  await db.query('USE ??', [database]);
  await db.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'));
  const password = randomBytes(16).toString('hex');
  const hash = await bcrypt.hash(password, 4);
  await db.execute(`INSERT INTO users (id, email, name, role, password) VALUES
    (11, 'first@example.test', 'First member', 'user', ?),
    (22, 'second@example.test', 'Second member', 'user', ?)`, [hash, hash]);
  await db.execute(`INSERT INTO server_email_accounts
    (id, email_address, server_username, linked_user_id, email_password_encrypted) VALUES
    (101, 'mail-a@example.test', 'a', 11, 'fixture'), (102, 'mail-b@example.test', 'b', 22, 'fixture')`);

  // Finish both app processes before dropping their scratch database.
  await t.test('signed-in members, hosted MCP tools and live mailbox eligibility changes', async t => {
    const origin = await startApp(t, database, env);
    const { client } = await openClient(t, { mode: 'http', origin });
    const get = (route, token) => fetch(origin + route, { headers: { Authorization: 'Bearer ' + token } });
    const list = () => client.callTool({ name: 'list_mailboxes', arguments: {} });
    const expectHostedFolder = async () => {
      const result = await list();
      assert.ok(!result.isError, result.content[0].text);
      assert.equal(JSON.parse(result.content[0].text)[0].path, 'mail-a@example.test');
    };
    const expectRevoked = async () => {
      const result = await list();
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /HTTP 403/);
    };
    const login = async email => {
      const response = await fetch(origin + '/api/auth/login', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password })
      });
      assert.equal(response.status, 200);
      return (await response.json()).token;
    };
    const memberFolder = async token => {
      const response = await get('/api/webmail/mailboxes', token);
      assert.equal(response.status, 200);
      return (await response.json()).mailboxes[0].path;
    };

    const first = await login('first@example.test');
    const second = await login('second@example.test');
    await expectHostedFolder();
    assert.equal(await memberFolder(first), 'mail-a@example.test');
    assert.equal(await memberFolder(second), 'mail-b@example.test');

    // Full SDK -> hosted MCP -> Express/SQL -> EmailManager/IMAP traversal.
    for (const [name, args] of [['list_messages', {}], ['search_messages', { query: 'note' }]]) {
      const uids = [];
      let cursor;
      for (let page = 0; page < 3; page++) {
        const result = await client.callTool({
          name, arguments: { ...args, limit: 2, ...(cursor ? { cursor } : { page: true }) }
        });
        assert.ok(!result.isError, result.content[0].text);
        const data = JSON.parse(result.content[0].text);
        for (const email of data.emails) {
          assert.equal(email.mailbox, 'INBOX');
          uids.push(email.uid);
        }
        cursor = data.nextCursor;
        if (page < 2) assert.ok(typeof cursor === 'string' && cursor.length > 0);
      }
      assert.equal(cursor, null);
      assert.deepEqual(uids, [117, 105, 41, 23, 7]);
    }

    const detail = await client.callTool({ name: 'get_message', arguments: { uid: 23 } });
    assert.ok(!detail.isError, detail.content[0].text);
    const email = JSON.parse(detail.content[0].text);
    assert.equal(email.uid, 23);
    assert.equal(email.text, 'A synthetic note.');
    assert.equal(email.mailbox, 'INBOX');
    const absent = await client.callTool({ name: 'get_message', arguments: { uid: 24 } });
    assert.equal(absent.isError, true);
    assert.match(absent.content[0].text, /HTTP 404/);

    const draft = await client.callTool({
      name: 'create_draft', arguments: { to: 'recipient@example.test', subject: 'Fixture draft', text: 'Stored in memory.' }
    });
    assert.ok(!draft.isError, draft.content[0].text);
    const { draftId } = JSON.parse(draft.content[0].text);
    assert.ok(draftId);
    const matches = await client.callTool({
      name: 'search_messages', arguments: { mailbox: 'Drafts', query: draftId }
    });
    assert.ok(!matches.isError, matches.content[0].text);
    const headers = JSON.parse(matches.content[0].text);
    assert.equal(headers.length, 1);
    assert.equal(headers[0].messageId, draftId);
    const saved = await client.callTool({ name: 'get_message', arguments: { mailbox: 'Drafts', uid: headers[0].uid } });
    assert.ok(!saved.isError, saved.content[0].text);
    const savedEmail = JSON.parse(saved.content[0].text);
    assert.equal(savedEmail.subject, 'Fixture draft');
    assert.equal(savedEmail.text.trimEnd(), 'Stored in memory.');
    const otherDrafts = await get('/api/webmail/inbox?mailbox=Drafts', second);
    assert.equal(otherDrafts.status, 200);
    assert.deepEqual((await otherDrafts.json()).emails, []);

    for (const route of ['/api/auth/me', '/api/webmail/scheduled']) {
      const denied = await get(route, HOSTED_API_TOKEN);
      assert.equal(denied.status, 403);
      await denied.text();
      const allowed = await get(route, second);
      assert.equal(allowed.status, 200);
      const data = await allowed.json();
      if (route === '/api/auth/me') assert.equal(data.user.id, 22);
      else assert.deepEqual(data.emails, []);
    }

    t.diagnostic('Five hosted tools exercised with synthetic IMAP: folder identity, two paged traversals, UID reads and draft Message-ID lookup.');
    t.diagnostic('Both member logins succeeded. Two session-only routes admitted an ordinary member and denied the hosted service.');

    // Reassign the pinned row and give its former owner another active mailbox.
    // The hosted credential should immediately lose access to both of them.
    await db.query('UPDATE server_email_accounts SET linked_user_id = IF(id = 101, 22, 11)');
    await expectRevoked();
    assert.equal(await memberFolder(first), 'mail-b@example.test');
    assert.equal(await memberFolder(second), 'mail-a@example.test');
    await db.query('UPDATE server_email_accounts SET linked_user_id = IF(id = 101, 11, 22)');
    await expectHostedFolder();

    for (const [change, restore] of [
      ["UPDATE users SET email_provider = 'google_workspace' WHERE id = 11", "UPDATE users SET email_provider = NULL WHERE id = 11"],
      ["UPDATE users SET role = 'pending_agreement' WHERE id = 11", "UPDATE users SET role = 'user' WHERE id = 11"],
      ["UPDATE users SET account_type = 'ai_agent' WHERE id = 11", "UPDATE users SET account_type = 'human' WHERE id = 11"],
      ["UPDATE server_email_accounts SET server_status = 'inactive' WHERE id = 101", "UPDATE server_email_accounts SET server_status = 'active' WHERE id = 101"],
      ["UPDATE server_email_accounts SET email_password_encrypted = NULL WHERE id = 101", "UPDATE server_email_accounts SET email_password_encrypted = 'fixture' WHERE id = 101"]
    ]) {
      await db.query(change);
      await expectRevoked();
      assert.equal(await memberFolder(second), 'mail-b@example.test');
      await db.query(restore);
      await expectHostedFolder();
    }
    t.diagnostic('Reassignment, provider, agreement, account type, mailbox status and credential changes each revoked hosted access. Restoring each binding re-enabled it.');
  });
});
