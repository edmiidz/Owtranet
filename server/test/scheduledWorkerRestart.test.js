// Use OWTRANET_SCHEDULED_TEST_SOCKET or OWTRANET_SCHEDULED_TEST_PORT with a disposable MySQL 8 server.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const mysql = require('mysql2/promise');
const { testDatabaseConfig } = require('../../test/db/scheduledTestDatabase');
const queue = require('../lib/scheduledEmails');

const exec = promisify(execFile);

test('scheduled worker honors durable mailbox bindings after process restarts', { skip: !testDatabaseConfig }, async t => {
  const database = 'owtranet_worker_' + randomUUID().replaceAll('-', '');
  const admin = await mysql.createConnection(testDatabaseConfig);
  t.after(() => admin.end());
  await admin.query('CREATE DATABASE ' + database);
  const db = mysql.createPool({ ...testDatabaseConfig, database, multipleStatements: true });
  t.after(async () => {
    try {
      await db.query('DROP DATABASE ' + database);
    } finally {
      await db.end();
    }
  });

  await db.query(await readFile(path.join(__dirname, '../../db/schema.sql'), 'utf8'));
  await db.execute(`CREATE TABLE fake_smtp (login_name TEXT, sender TEXT, recipient TEXT, subject TEXT)`);
  await db.execute(`INSERT INTO users (id,email,password,name,role,email_provider) VALUES
    (2,'first@example.invalid','','First','user','self_hosted'),
    (3,'second@example.invalid','','Second','user','self_hosted')`);
  const address = 'team@example.invalid';
  const recipient = 'recipient@example.invalid';
  const createAccount = (owner) => db.execute(
    `INSERT INTO server_email_accounts (id,email_address,server_username,linked_user_id,email_password_encrypted)
     VALUES (7, ?, ?, ?, 'fixture')`, [address, address, owner]);
  await createAccount(2);
  async function enqueue(subject, userId = 2) {
    const id = await queue.insertScheduledEmail(db, {
      userId, emailAccountId: 7, to: recipient, subject, scheduledAt: new Date(Date.now() - 60000),
    });
    assert.ok(id, 'fixture must be queued before starting the worker');
    return id;
  }
  async function state(id) {
    const [[row]] = await db.execute('SELECT status, attempts FROM scheduled_emails WHERE id=?', [id]);
    return row;
  }
  async function deliveries() {
    const [rows] = await db.execute('SELECT login_name, sender, recipient, subject FROM fake_smtp ORDER BY subject');
    return rows.map(row => {
      assert.equal(row.login_name, address);
      assert.equal(row.sender, `"${address}" <${address}>`);
      assert.equal(row.recipient, recipient);
      return row.subject;
    });
  }
  async function worker(stopAfterAccept = '') {
    const { stderr } = await exec(process.execPath, [
      '--require', path.join(__dirname, 'fixtures/scheduledWorkerTransport.cjs'),
      path.join(__dirname, '../cron/scheduledEmailSender.js'), '--apply',
    ], {
      timeout: 30000,
      env: {
        ...(testDatabaseConfig.socketPath ? { OWTRANET_SCHEDULED_TEST_SOCKET: testDatabaseConfig.socketPath } :
          { OWTRANET_SCHEDULED_TEST_PORT: String(testDatabaseConfig.port), DB_PORT: String(testDatabaseConfig.port) }),
        DB_HOST: '127.0.0.1', DB_NAME: database, DB_USER: 'root',
        DB_PASSWORD: '', DEFAULT_EMAIL_PROVIDER: 'self_hosted', JWT_SECRET: 'fixture',
        MAIL_SMTP_PASSWORD: 'fixture', OWTRANET_STOP_AFTER_ACCEPT: stopAfterAccept,
      },
    });
    assert.equal(stderr, '', 'the worker reports pass errors on stderr');
  }

  await t.test('two workers submit an authorized message exactly once', async () => {
    const id = await enqueue('first');
    await Promise.all([worker(), worker()]);
    assert.deepEqual(await state(id), { status: 'sent', attempts: 1 });
    assert.deepEqual(await deliveries(), ['first']);
    const [[log]] = await db.execute('SELECT sender,recipients FROM sent_emails WHERE subject=?', ['first']);
    assert.deepEqual(log, { sender: address, recipients: recipient });
  });

  await t.test('a later worker rejects old bindings and sends newly composed mail', async () => {
    const changes = [
      ['relink', 'UPDATE server_email_accounts SET linked_user_id=3 WHERE id=7',
        'UPDATE server_email_accounts SET linked_user_id=2 WHERE id=7'],
      ['reactivate', "UPDATE server_email_accounts SET server_status='inactive' WHERE id=7",
        "UPDATE server_email_accounts SET server_status='active' WHERE id=7"],
      ['provider', "UPDATE users SET email_provider='google_workspace' WHERE id=2",
        "UPDATE users SET email_provider='self_hosted' WHERE id=2"],
    ];
    for (const [name, disconnect, reconnect] of changes) {
      const id = await enqueue(name);
      await db.execute(disconnect);
      await db.execute(reconnect);
      await worker();
      assert.deepEqual(await state(id), { status: 'connection_changed', attempts: 0 }, name);
    }
    const replaced = await enqueue('before deletion');
    await db.execute('DELETE FROM server_email_accounts WHERE id=7');
    await createAccount(3); // Even reusing the same id and address cannot restore earlier sends.
    const current = await enqueue('new owner', 3);

    await worker();
    assert.deepEqual(await state(replaced), { status: 'connection_changed', attempts: 0 });
    assert.deepEqual(await state(current), { status: 'sent', attempts: 1 });
    assert.deepEqual(await deliveries(), ['first', 'new owner']);
  });

  await t.test('a crash after acceptance stays unresolved across restarts and reassignment', async () => {
    const id = await enqueue('interrupted', 3);
    await assert.rejects(worker('interrupted'), { code: 42 });
    assert.deepEqual(await state(id), { status: 'sending', attempts: 1 });
    assert.deepEqual(await deliveries(), ['first', 'interrupted', 'new owner']);
    await db.execute('UPDATE server_email_accounts SET linked_user_id=2 WHERE id=7');
    // Advance the stale-claim clock without waiting for the ten-minute threshold.
    await db.execute('UPDATE scheduled_emails SET updated_at=NOW()-INTERVAL 11 MINUTE WHERE id=?', [id]);
    await worker();
    await worker();
    assert.deepEqual(await state(id), { status: 'delivery_unknown', attempts: 1 });
    assert.equal(await queue.claimForUser(db, id, 3), false);
    assert.deepEqual(await deliveries(), ['first', 'interrupted', 'new owner']);
  });
});
