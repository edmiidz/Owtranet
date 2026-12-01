// This fixture runs only inside the child serving the HTTP integration test.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { once } = require('node:events');
const http = require('node:http');
const mysql = require('mysql2/promise');
const nodemailer = require('nodemailer');
const mailbox = require('../../lib/mailboxProvisioning');
const { EmailManager } = require('../../../emailUtils');

const { testDatabaseConfig } = require('../../../test/db/scheduledTestDatabase');
const { DB_NAME: database,
  FIXTURE_CALLS: calls, FIXTURE_CRASH_OPERATION: crashOperation, FIXTURE_CRASH_ADDRESS: crashAddress } = process.env;
assert.match(database, /^owtranet_http_[a-f0-9]{32}$/);
assert.ok(testDatabaseConfig && calls && process.send);
require('dotenv').config = () => ({}); // Never load an instance's settings.
for (const method of ['createPool', 'createConnection']) {
  const create = mysql[method];
  mysql[method] = options => {
    assert.equal(options.database, database);
    return create({ ...options, ...testDatabaseConfig });
  };
}

// server.js normally chooses its own listening address. Let the OS assign a
// port on loopback and report it only after the HTTP server is listening.
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function (port, callback) {
  assert.equal(Number(port), 0);
  return listen.call(this, 0, '127.0.0.1', () => {
    callback();
    process.send({ port: this.address().port });
  });
};

function record(event) {
  fs.appendFileSync(calls, JSON.stringify(event) + '\n');
}
mailbox.hostRouting = async ({ operation = 'provision', address, owner_key: key }) => {
  assert.match(address, /@example\.invalid$/);
  record({ operation, address, key });
  if (operation === crashOperation && address === crashAddress) process.exit(42);
};
EmailManager.prototype.connectToMailbox = async ({ email_address: address }) => {
  if (address === process.env.FIXTURE_LOGIN_FAILURE) throw new Error('Fixture mailbox offline');
  return { imap: { end() {} } };
};
EmailManager.prototype.saveSentEmail = async () => {};
nodemailer.createTransport = ({ auth }) => ({
  verify: async () => true, close() {},
  async sendMail({ to, subject }) {
    assert.match(to, /@example\.invalid$/);
    if (subject === process.env.FIXTURE_HOLD_SUBJECT) {
      const release = once(process, 'message', { signal: AbortSignal.timeout(10000) });
      process.send('smtp-entered');
      assert.equal((await release)[0], 'release-smtp');
    }
    record({ operation: 'smtp', login: auth.user, to, subject });
    return { messageId: '<http-fixture@example.invalid>', accepted: [to], rejected: [] };
  }
});
