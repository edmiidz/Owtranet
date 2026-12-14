const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const test = require('node:test');
const { simpleParser } = require('mailparser');
const { EmailManager } = require('../emailUtils');

function fixture(append) {
  const sessions = [];
  const manager = Object.create(EmailManager.prototype);
  manager.connectToMailbox = async (account, folder) => {
    assert.equal(folder, 'Drafts');
    const imap = new EventEmitter();
    const session = { account, messages: [], ends: 0, imap };
    sessions.push(session);
    imap.end = () => { session.ends++; };
    imap.append = (message, options, acknowledge) => {
      assert.ok(Buffer.isBuffer(message));
      assert.deepEqual(options, { mailbox: 'Drafts', flags: ['\\Draft'] });
      session.messages.push(message);
      append(imap, acknowledge);
    };
    return { imap };
  };
  return { manager, sessions };
}

test('a draft receipt follows one IMAP acknowledgement and identifies the stored MIME message', async () => {
  const waiting = new EventEmitter();
  const { manager, sessions } = fixture((_imap, acknowledge) => waiting.emit('append', acknowledge));
  const account = { email_address: 'member@example.test' };
  const draft = {
    to: 'reader@example.test, other@example.test', cc: 'copy@example.test', bcc: 'private@example.test',
    subject: 'Summer café ✓', text: 'First line\nSecond line with accents é',
    html: '<p>HTML is ignored for drafts</p>'
  };
  const append = once(waiting, 'append');
  let settled = false;
  const result = manager.saveDraft(account, draft).then(id => { settled = true; return id; });
  const [acknowledge] = await append;
  const [session] = sessions;
  assert.equal(session.account, account);
  assert.equal(session.messages.length, 1);
  const parsed = await simpleParser(session.messages[0]);
  assert.equal(settled, false);
  assert.equal(session.ends, 0);
  assert.equal(parsed.from.value[0].address, account.email_address);
  assert.deepEqual(parsed.to.value.map(person => person.address), ['reader@example.test', 'other@example.test']);
  assert.equal(parsed.cc.value[0].address, draft.cc);
  assert.equal(parsed.bcc.value[0].address, draft.bcc);
  assert.equal(parsed.subject, draft.subject);
  assert.equal(parsed.text.trimEnd(), draft.text);
  assert.equal(parsed.headers.get('content-type').value, 'text/plain');
  assert.equal(parsed.html, false);
  acknowledge(null);
  const id = await result;
  assert.match(id, /^<draft-[a-f\d-]{36}@[^>]+>$/);
  assert.equal(id, parsed.messageId);
  assert.equal(session.ends, 1);
});

test('concurrent drafts for two members have distinct receipts and retain the empty draft defaults', async () => {
  const { manager, sessions } = fixture((_imap, acknowledge) => setImmediate(() => acknowledge(null)));
  const accounts = Array.from({ length: 8 }, (_, index) => ({ email_address: `member-${index % 2}@example.test` }));
  const receipts = await Promise.all(accounts.map(account => manager.saveDraft(account, {})));
  assert.equal(new Set(receipts).size, accounts.length);
  assert.equal(sessions.length, accounts.length);
  for (const session of sessions) {
    assert.equal(session.messages.length, 1);
    const parsed = await simpleParser(session.messages[0]);
    assert.equal(parsed.from.value[0].address, session.account.email_address);
    assert.equal(parsed.messageId, receipts[accounts.indexOf(session.account)]);
    assert.equal(parsed.subject, '(no subject)');
    assert.equal((parsed.text ?? '').trim(), '');
    assert.equal(parsed.bcc, undefined);
    assert.equal(session.ends, 1);
  }
});

test('failed or unconfirmed APPEND rejects, releases the connection, and never repeats the write', async () => {
  const failure = new Error('fixture append rejected');
  for (const fail of [
    (_imap, cb) => cb(failure),
    () => { throw failure; },
    (imap, cb) => { imap.emit('error', failure); cb(null); },
    (imap, cb) => { imap.emit('end'); imap.emit('close'); cb(null); },
    (imap, cb) => { imap.emit('close'); cb(null); }
  ]) {
    const { manager, sessions } = fixture(fail);
    await assert.rejects(manager.saveDraft({ email_address: 'member@example.test' }, {}),
      /fixture append rejected|closed before confirming/);
    const [session] = sessions;
    assert.equal(session.messages.length, 1);
    assert.equal(session.ends, 1);
    assert.deepEqual(session.imap.eventNames(), []);
  }
});

test('a missing Drafts folder is reported without attempting an append', async () => {
  const manager = Object.create(EmailManager.prototype);
  let opens = 0;
  manager.connectToMailbox = async (_account, folder) => {
    opens++;
    assert.equal(folder, 'Drafts');
    throw new Error('Folder does not exist');
  };
  await assert.rejects(manager.saveDraft({ email_address: 'member@example.test' }, {}), /Folder does not exist/);
  assert.equal(opens, 1);
});
