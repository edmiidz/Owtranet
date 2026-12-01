const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mailboxAddress, verifyLogin, SetupError } = require('../lib/mailboxProvisioning');

test('only canonical virtual addresses under the configured domain can be provisioned', () => {
  assert.equal(mailboxAddress('Jane.Example@Work.Example', 'work.example'), 'jane.example@work.example');
  for (const address of ['other@example.test','user..name@work.example','alias/@work.example','@work.example','-user@work.example']) {
    assert.equal(mailboxAddress(address, 'work.example'), null);
  }
});

test('readiness probes open the intended INBOX and verify SMTP without transmitting mail', async () => {
  const calls = [];
  const config = {server_username:'member@example.invalid',email_address:'member@example.invalid'};
  await verifyLogin({
    async connectToMailbox(account, mailbox) {
      assert.deepEqual(account, config);
      calls.push(mailbox);
      return {imap:{end(){calls.push('imapEnd');}}};
    },
    createSmtpConnection(account) {
      assert.deepEqual(account, config);
      return {async verify(){calls.push('smtpVerify');}, close(){calls.push('smtpClose');}};
    },
  }, config.email_address);
  assert.deepEqual(calls, ['INBOX','imapEnd','smtpVerify','smtpClose']);
});

test('a service error returns an actionable message without exposing raw authentication details', async () => {
  const backend = {connectToMailbox(){throw new Error('synthetic-sensitive-diagnostic');}};
  await assert.rejects(verifyLogin(backend,'member@example.invalid'), e =>
    e instanceof SetupError && e.status === 503 && !e.message.includes('synthetic-sensitive-diagnostic'));
});
