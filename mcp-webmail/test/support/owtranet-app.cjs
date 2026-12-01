// Child process for the optional real-router / MySQL integration test.
const { createRequire } = require('node:module');

function startFixture() {
  // The root app and the MCP SDK install different Express major versions.
  const requireFromOwtranet = createRequire(require.resolve('../../../server.js'));
  const express = requireFromOwtranet('express');
  const { EmailManager } = requireFromOwtranet('./emailUtils');
  const { simpleParser } = requireFromOwtranet('mailparser');
  const { createImapMailbox } = requireFromOwtranet('./test/support/webmailImap');
  const rows = [7, 23, 41, 105, 117].map(uid => ({
    uid, subject: `Fixture note ${uid}`, text: 'A synthetic note.', date: new Date(2025, 0, uid)
  }));
  // Real EmailManager header parsing and paging use synthetic IMAP SEARCH and
  // FETCH events. The listing identifies the actual mailbox row from MySQL.
  const inbox = createImapMailbox({ rows });
  const draftsByAccount = new Map();
  EmailManager.prototype.connectToMailbox = async function (account, folder) {
    if (folder !== 'Drafts') return inbox.connectToMailbox();
    if (!draftsByAccount.has(account.id)) draftsByAccount.set(account.id, createImapMailbox({ rows: [] }));
    const drafts = draftsByAccount.get(account.id);
    const connection = await drafts.connectToMailbox();
    connection.imap.append = (raw, options, callback) => {
      if (options.mailbox !== 'Drafts' || !options.flags.includes('\\Draft')) {
        return callback(new Error('Expected a Drafts APPEND with the draft flag'));
      }
      simpleParser(raw).then(message => {
        drafts.rows.push({
          uid: drafts.rows.length + 1, subject: message.subject, messageId: message.messageId,
          text: message.text, date: message.date
        });
        callback(null);
      }, callback);
    };
    return connection;
  };
  EmailManager.prototype.getMailboxes = async function (account) {
    return [{ name: account.email_address, path: account.email_address, flags: [], children: [] }];
  };

  // Production starts its own listener. Keep the real Express stack, binding
  // this test's listener to a fresh loopback port.
  const listen = express.application.listen;
  express.application.listen = function (_port, ready) {
    return listen.call(this, 0, '127.0.0.1', function () {
      ready();
      process.send({ port: this.address().port });
    });
  };
  requireFromOwtranet('./server.js');
}

if (process.send && process.argv[2] === '--scratch-app') startFixture();
