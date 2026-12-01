// Loaded only by the scheduled worker CLI test, before the worker imports emailUtils.
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const nodemailer = require('nodemailer');
const { EmailManager } = require('../../../emailUtils');
const { testDatabaseConfig } = require('../../../test/db/scheduledTestDatabase');

const database = process.env.DB_NAME;
assert.match(database, /^owtranet_worker_[a-f0-9]{32}$/);
assert.ok(testDatabaseConfig);
require('dotenv').config = () => ({}); // Keep application .env out of the child.
if (testDatabaseConfig.socketPath) {
  for (const method of ['createPool', 'createConnection']) {
    const create = mysql[method];
    mysql[method] = options => {
      assert.equal(options.database, database);
      return create({ ...options, ...testDatabaseConfig });
    };
  }
}

// Record acceptance independently of the worker transaction. A worker exit after
// this insert mirrors an accepted message for which no completion was recorded.
nodemailer.createTransport = ({ auth }) => ({
  async sendMail({ from, to, subject }) {
    const db = await mysql.createConnection({ ...testDatabaseConfig, database });
    try {
      await db.execute('INSERT INTO fake_smtp (login_name, sender, recipient, subject) VALUES (?, ?, ?, ?)',
        [auth.user, from, to, subject]);
    } finally {
      await db.end();
    }
    if (subject === process.env.OWTRANET_STOP_AFTER_ACCEPT) process.exit(42);
    return { messageId: '<scheduled-fixture@example.invalid>', accepted: [to], rejected: [] };
  }
});

// The sent-mail activity log still uses the real database. Suppress the copy to
// the IMAP Sent folder so the test never opens a mail socket.
EmailManager.prototype.saveSentEmail = async () => {};
