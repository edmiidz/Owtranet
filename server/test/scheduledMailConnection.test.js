// Use OWTRANET_SCHEDULED_TEST_SOCKET or OWTRANET_SCHEDULED_TEST_PORT with a disposable MySQL 8 server.
// The fixture creates and removes its own schema; SMTP is an in-memory stub.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const mysql = require('mysql2/promise');
const { testDatabaseConfig } = require('../../test/db/scheduledTestDatabase');
const queue = require('../lib/scheduledEmails');

test('mailbox and member bindings follow committed MySQL changes', { skip: !testDatabaseConfig }, async (t) => {
  const schema = 'owtranet_queue_' + randomUUID().replaceAll('-', '');
  const admin = await mysql.createConnection(testDatabaseConfig);
  await admin.query('CREATE DATABASE ' + schema);
  const db = mysql.createPool({ ...testDatabaseConfig, database: schema, multipleStatements: true });
  t.after(async () => {
    try {
      await db.end();
      await admin.query('DROP DATABASE ' + schema);
    } finally { await admin.end(); }
  });
  await db.query(await fs.readFile(path.join(__dirname, '../../db/schema.sql'), 'utf8'));
  await db.execute(`INSERT INTO users (id, email, password, name, role, email_provider) VALUES
    (2, 'owner@example.invalid', '', 'Owner', 'user', 'self_hosted'),
    (3, 'admin@example.invalid', '', 'Admin', 'admin', 'self_hosted')`);
  await db.execute(`INSERT INTO server_email_accounts
    (id, email_address, server_username, linked_user_id, email_password_encrypted)
    VALUES (7, 'mail@example.invalid', 'mail', 2, 'synthetic')`);

  const message = {
    emailAccountId: 7, userId: 2, to: 'recipient@example.invalid',
    subject: 'Fixture', scheduledAt: new Date(Date.now() + 3600000),
  };
  const enqueue = () => queue.insertScheduledEmail(db, message);
  const rejectedMail = { sendEmail: () => assert.fail('unavailable mailbox reached SMTP') };

  assert.equal(await queue.insertScheduledEmail(db, { ...message, userId: 3 }), null);
  const initial = await enqueue();
  assert.ok(initial);
  assert.equal(await queue.claimForUser(db, initial, 3), false);
  assert.equal(await queue.claim(db, initial), false); // still in the future
  assert.equal(await queue.rescheduleForUser(db, initial, 3, message.scheduledAt), false);
  assert.equal(await queue.cancelForUser(db, initial, 3), false);
  assert.deepEqual(await queue.listForUser(db, 3), []);
  await db.execute('UPDATE server_email_accounts SET linked_user_id = 3 WHERE id = 7');
  await db.execute('UPDATE server_email_accounts SET linked_user_id = 2 WHERE id = 7');
  assert.equal((await queue.listForUser(db, 2))[0].status, 'connection_changed');
  assert.equal(await queue.rescheduleForUser(db, initial, 2, message.scheduledAt), false);
  assert.equal(await queue.claimForUser(db, initial, 2), true);
  assert.equal((await queue.sendClaimed(db, rejectedMail, initial)).outcome, 'connection_changed');
  assert.equal(await queue.claimForUser(db, initial, 2), false);

  // Loss followed by restoration must never reauthorize the earlier message.
  const changes = [
    ["UPDATE users SET email_provider = 'google_workspace' WHERE id = 2",
     "UPDATE users SET email_provider = 'self_hosted' WHERE id = 2"],
    ["UPDATE users SET role = 'pending_agreement' WHERE id = 2",
     "UPDATE users SET role = 'user' WHERE id = 2"],
    ["UPDATE server_email_accounts SET server_status = 'inactive' WHERE id = 7",
     "UPDATE server_email_accounts SET server_status = 'active' WHERE id = 7"],
    ["UPDATE server_email_accounts SET email_password_encrypted = NULL WHERE id = 7",
     "UPDATE server_email_accounts SET email_password_encrypted = 'synthetic' WHERE id = 7"],
  ];
  for (const [disconnect, restore] of changes) {
    const id = await enqueue();
    await db.execute(disconnect);
    assert.equal(await enqueue(), null);
    await db.execute(restore);
    assert.equal(await queue.markChangedConnections(db), 1);
    assert.equal((await queue.getForUser(db, id, 2)).status, 'connection_changed');
    assert.equal(await queue.claimForUser(db, id, 2), false);
  }

  const good = await enqueue();
  await db.execute("UPDATE users SET role = 'moderator', name = 'Edited' WHERE id = 2");
  await db.execute("UPDATE server_email_accounts SET email_password_encrypted = 'rotated' WHERE id = 7");
  assert.equal(await queue.rescheduleForUser(db, good, 2, new Date(Date.now() - 1000)), true);
  assert.equal(await queue.claim(db, good), true);
  const editor = await db.getConnection();
  try {
    await editor.execute('SET SESSION innodb_lock_wait_timeout = 1');
    const result = await queue.sendClaimed(db, { async sendEmail(account) {
      assert.equal(account.id, 7);
      for (const sql of ['UPDATE server_email_accounts SET linked_user_id = 3 WHERE id = 7',
                         "UPDATE users SET email_provider = 'microsoft_365' WHERE id = 2"]) {
        await assert.rejects(editor.execute(sql), { code: 'ER_LOCK_WAIT_TIMEOUT' });
      }
      return { messageId: '<fixture@example.invalid>' };
    } }, good);
    assert.equal(result.outcome, 'sent');
  } finally { editor.release(); }
  await db.execute('UPDATE server_email_accounts SET linked_user_id = 3 WHERE id = 7');
  assert.equal((await queue.getForUser(db, good, 2)).status, 'sent');
  const unsent = await queue.insertScheduledEmail(db, { ...message, userId: 3 });
  assert.ok(unsent);
  await db.execute('DELETE FROM server_email_accounts WHERE id = 7');
  assert.equal(await queue.markChangedConnections(db), 1);
  assert.equal((await queue.getForUser(db, unsent, 3)).status, 'connection_changed');
  await db.execute('DELETE FROM users WHERE id = 3');
  assert.deepEqual(await queue.listForUser(db, 3), []);
});
