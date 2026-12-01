// Opt in with OWTRANET_SCHEDULED_TEST_SOCKET or OWTRANET_SCHEDULED_TEST_PORT.
// Each run uses its own database on a disposable local MySQL server.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');

const { testDatabaseConfig } = require('../../test/db/scheduledTestDatabase');
const root = path.resolve(__dirname, '../..');

async function startApp(children, env, cwd) {
  const app = fork(path.join(root, 'server.js'), [], {
    cwd, env, silent: true,
    execArgv: ['--require', path.join(__dirname, 'fixtures/mailboxLifecyclePreload.cjs')],
  });
  const exited = once(app, 'exit');
  let output = '';
  for (const stream of [app.stdout, app.stderr]) {
    stream.on('data', chunk => { output = (output + chunk).slice(-2400); });
  }
  children.set(app, exited);
  app.once('exit', () => children.delete(app));
  const ready = once(app, 'message', { signal: AbortSignal.timeout(15000) });
  const [{ port }] = await Promise.race([ready, exited.then(([code]) => {
    throw new Error(`Server exited during startup (${code}): ${output}`);
  })]);
  async function request(method, route, userId, body) {
    const token = jwt.sign({ userId, role: userId === 1 ? 'admin' : 'user' }, env.JWT_SECRET);
    return fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(12000),
    });
  }
  return {
    child: app,
    async json(method, route, userId, body, status = 200) {
      const response = await request(method, route, userId, body);
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result;
    },
    async interrupt(method, route, body) {
      // The fake host deliberately exits before the API can reply.
      await assert.rejects(request(method, route, 1, body), /fetch failed/);
      assert.deepEqual(await exited, [42, null]);
    },
  };
}

test('mailbox administration and scheduled Send now survive application restarts', { skip: !testDatabaseConfig }, async () => {
  const database = 'owtranet_http_' + randomUUID().replaceAll('-', '');
  const admin = await mysql.createConnection(testDatabaseConfig);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'owtranet-http-'));
  const calls = path.join(dir, 'calls.jsonl');
  const db = mysql.createPool({ ...testDatabaseConfig, database, multipleStatements: true });
  const children = new Map();
  try {
    await admin.query('CREATE DATABASE ' + database);
    await db.query(await fs.readFile(path.join(root, 'db/schema.sql'), 'utf8'));
    await db.execute(`INSERT INTO users (id,email,password,name,role,email_provider) VALUES
      (1,'admin@example.invalid','','Admin','admin','self_hosted'),
      (2,'first@example.invalid','','Owner','user','self_hosted'),
      (3,'second@example.invalid','','Partial','user','self_hosted'),
      (4,'third@example.invalid','','Requester','user','self_hosted')`);
    const events = async () => (await fs.readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const env = {
      NODE_ENV: 'test', PORT: '0', DB_USER: 'root', DB_NAME: database,
      ...(testDatabaseConfig.socketPath ? { OWTRANET_SCHEDULED_TEST_SOCKET: testDatabaseConfig.socketPath }
        : { OWTRANET_SCHEDULED_TEST_PORT: String(testDatabaseConfig.port) }),
      FIXTURE_CALLS: calls,
      JWT_SECRET: randomUUID(), MAIL_SMTP_PASSWORD: 'fixture', COMPANY_EMAIL_DOMAIN: 'example.invalid',
    };
    const create = '/api/admin/email/create-account';
    const remove = '/api/admin/company-email/delete';
    const member = { user_id: 2, username: 'member' };
    const partial = { user_id: 3, username: 'partial' };
    const address = 'member@example.invalid';
    const partialAddress = 'partial@example.invalid';
    let app = await startApp(children, { ...env, FIXTURE_CRASH_OPERATION: 'provision', FIXTURE_CRASH_ADDRESS: address }, dir);
    await app.interrupt('POST', create, member);
    const [[reservation]] = await db.execute('SELECT owner_key,account_id FROM mailbox_provisioning WHERE user_id=2');
    assert.equal(reservation.account_id, null);

    app = await startApp(children, { ...env, FIXTURE_CRASH_OPERATION: 'delete', FIXTURE_CRASH_ADDRESS: partialAddress,
      FIXTURE_LOGIN_FAILURE: partialAddress }, dir);
    const ready = await app.json('POST', create, 1, member, 201);
    assert.equal(ready.provisioning_state, 'ready');
    assert.equal((await app.json('POST', create, 1, member)).account_id, ready.account_id);
    for (let i = 0; i < 2; i++) {
      await app.json('POST', '/api/admin/email/repair/' + address, 1);
    }
    await db.execute('UPDATE server_email_accounts SET linked_user_id=NULL WHERE id=?', [ready.account_id]);
    await app.json('POST', '/api/admin/email/repair/' + address, 1, undefined, 409);
    await db.execute('UPDATE server_email_accounts SET linked_user_id=2 WHERE id=?', [ready.account_id]);
    const ownerOps = (await events()).filter(e => e.address === address);
    assert.deepEqual(ownerOps.map(e => e.operation), ['provision', 'provision', 'repair', 'repair']);
    assert.ok(ownerOps.every(e => e.key === reservation.owner_key));

    // The primary address is registered after the request, before the admin approval.
    const [request] = await db.execute(
      'INSERT INTO email_requests (user_id, requested_email) VALUES (?,?)', [4, 'reserved@example.invalid']);
    await db.execute("UPDATE users SET email='reserved@example.invalid' WHERE id=3");
    await app.json('PUT', '/api/email-requests/' + request.insertId, 1, { status: 'approved' }, 409);
    assert.ok(!(await events()).some(e => e.address === 'reserved@example.invalid'));

    const message = { to: 'recipient@example.invalid', text: 'Fixture body', subject: 'Accepted after restart',
      scheduled_at: new Date(Date.now() + 3600000).toISOString() };
    const first = await app.json('POST', '/api/webmail/compose', 2, message);
    const second = await app.json('POST', '/api/webmail/compose', 2, { ...message, subject: 'Queued before retirement' });
    assert.ok(first.scheduled && second.scheduled);
    await app.json('POST', create, 1, partial, 503);
    const [[incomplete]] = await db.execute('SELECT state,account_id FROM mailbox_provisioning WHERE user_id=3');
    assert.equal(incomplete.state, 'needs_attention');
    assert.equal(incomplete.account_id, null);
    await app.interrupt('DELETE', remove, { user_id: 3 });

    app = await startApp(children, { ...env, FIXTURE_HOLD_SUBJECT: message.subject }, dir);
    // No route or irreversible host operation is needed to reject reactivation:
    // the decision to retire the incomplete mailbox was durable before the call.
    await app.json('POST', create, 1, partial, 409);
    await app.json('POST', '/api/admin/email/repair/' + partialAddress, 1, undefined, 409);
    await app.json('DELETE', remove, 1, { user_id: 3 });
    await app.json('DELETE', remove + '-orphaned', 1, { email_address: partialAddress });
    const [[retired]] = await db.execute('SELECT routing_state,linked_user_id FROM server_email_accounts WHERE email_address=?', [partialAddress]);
    assert.deepEqual([retired.routing_state, retired.linked_user_id], ['retired', null]);
    assert.equal((await events()).filter(e => e.operation === 'provision' && e.address === partialAddress).length, 1);

    const dispatch = row => '/api/webmail/scheduled/' + row.id + '/send-now';
    const confirmedMailbox = { user_id: 2, account_id: ready.account_id, email_address: address };
    const smtpEntered = once(app.child, 'message', { signal: AbortSignal.timeout(10000) });
    async function retireWhileSending() {
      assert.equal((await smtpEntered)[0], 'smtp-entered');
      let completed = false;
      const retire = app.json('DELETE', remove, 1, confirmedMailbox).then(result => {
        completed = true;
        return result;
      });
      async function observeWait() {
        try {
          // This is the connection handling retirement. Observe a real InnoDB
          // row-lock wait rather than assuming two overlapping fetches raced.
          const deadline = Date.now() + 6000;
          while (true) {
            const [waiters] = await db.query(`SELECT 1 FROM performance_schema.data_lock_waits w
              JOIN performance_schema.threads t ON t.thread_id=w.requesting_thread_id
              WHERE t.processlist_id=IS_USED_LOCK('owtranet.mailbox.provisioning') AND t.processlist_db=DATABASE()`);
            if (waiters.length) break;
            assert.ok(Date.now() < deadline, 'retirement never waited for the in-flight send');
            await delay(30);
          }
          assert.equal(completed, false);
          assert.ok(!(await events()).some(e => e.operation === 'delete' && e.address === address));
        } finally {
          app.child.send('release-smtp');
        }
      }
      const [result] = await Promise.all([retire, observeWait()]);
      return result;
    }
    const [sent, removed] = await Promise.all([app.json('POST', dispatch(first), 2), retireWhileSending()]);
    assert.equal(sent.success, true);
    assert.equal(removed.deleted_email, address);
    await app.json('POST', dispatch(first), 2, undefined, 409);
    await app.json('POST', dispatch(second), 2, undefined, 409);
    const { emails } = await app.json('GET', '/api/webmail/scheduled', 2);
    assert.equal(emails.find(e => e.id === first.id).status, 'sent');
    assert.equal(emails.find(e => e.id === second.id).status, 'connection_changed');
    assert.deepEqual((await events()).filter(e => e.operation === 'smtp' && e.login === address)
      .map(e => [e.to, e.subject]), [[message.to, message.subject]]);

    // The confirmation in a stale tab still names the member's old mailbox.
    const replacement = await app.json('POST', create, 1, { user_id: 2, username: 'replacement' }, 201);
    await app.json('DELETE', remove, 1, confirmedMailbox, 409);
    await app.json('DELETE', remove, 1, { ...confirmedMailbox, email_address: replacement.email_address }, 409);
    const [[current]] = await db.execute('SELECT routing_state,linked_user_id FROM server_email_accounts WHERE id=?', [replacement.account_id]);
    assert.deepEqual([current.routing_state, current.linked_user_id], ['normal', 2]);

    // An orphan can also acquire an owner between displaying and confirming it.
    const orphanAddress = 'legacy@example.invalid';
    const [legacy] = await db.execute(`INSERT INTO server_email_accounts
      (email_address,server_username,email_password_encrypted) VALUES (?,'legacy','fixture')`, [orphanAddress]);
    const displayedOrphan = { account_id: legacy.insertId, email_address: orphanAddress };
    await app.json('POST', '/api/admin/email/link-account', 1, { account_id: legacy.insertId, user_id: 4 });
    await app.json('DELETE', remove + '-orphaned', 1, displayedOrphan, 409);
    assert.ok(!(await events()).some(e => e.operation === 'delete' &&
      [replacement.email_address, orphanAddress].includes(e.address)));
  } finally {
    for (const [child, exited] of children) {
      child.kill('SIGTERM');
      await exited;
    }
    try { await db.end(); await admin.query('DROP DATABASE IF EXISTS ' + database); }
    finally { await admin.end(); await fs.rm(dir, { recursive: true, force: true }); }
  }
});
