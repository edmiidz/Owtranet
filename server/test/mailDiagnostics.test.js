const test = require('node:test');
const assert = require('node:assert/strict');
const { EmailManager } = require('../../emailUtils');
const { mailFailureCode } = require('../lib/mailDiagnostics');

test('outbound transport never logs synthetic message contents, envelope or SMTP data', async (t) => {
  const logs = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...parts) => logs.push(parts));
  const marker = 'private-fixture';
  const manager = Object.create(EmailManager.prototype);
  const config = { email_address: marker + '@example.invalid' };
  const message = { to: config.email_address, bcc: config.email_address, subject: marker, text: marker, attachments: [{ filename: marker }] };
  const response = { accepted: [config.email_address], messageId: marker };
  manager.createSmtpConnection = () => ({ sendMail: async () => response });
  const privateError = Object.assign(new Error(marker), { sql: marker, code: 'EENVELOPE', responseCode: 550 });
  manager.logSentEmail = manager.saveSentEmail = async () => { throw privateError; };
  const sent = await manager.sendEmail(config, message);
  assert.deepEqual(sent.accepted, response.accepted);
  manager.createSmtpConnection = () => ({ sendMail: async () => { throw privateError; } });
  await assert.rejects(manager.sendEmail(config, message), privateError);
  assert.equal(mailFailureCode(privateError), 'EENVELOPE SMTP 550');
  assert.equal(mailFailureCode({ code: marker }), 'OTHER');
  assert.equal(JSON.stringify(logs).includes(marker), false);
});
