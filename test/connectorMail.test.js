// Tests for server/lib/connectorMail.js: what Connect your AI's email routes
// return to an assistant, and what they refuse. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const m = require('../server/lib/connectorMail');

test('list items decode headers, flag unread, and carry their folder', () => {
  const item = m.listItem({
    uid: 9, flags: [], date: '2026-12-01T10:00:00Z', from: '=?UTF-8?Q?Ren=C3=A9e?= <r@example.com>',
    to: 'me@example.com', subject: '=?UTF-8?B?SGVsbG8=?=', attachments: [{ placeholder: true }], messageId: '<a@x>'
  }, 'INBOX');
  assert.equal(item.from, 'Renée <r@example.com>');
  assert.equal(item.subject, 'Hello');
  assert.equal(item.unread, true);
  assert.equal(item.has_attachments, true);
  assert.equal(item.folder, 'INBOX');
  assert.equal(m.listItem({ uid: 1, flags: ['\\Seen'] }, 'X').unread, false);
});

test('a message body is plain text in parts, attachments without their bytes', () => {
  const text = 'a'.repeat(m.TEXT_LIMIT + 10);
  const first = m.messageBody({ uid: 3, text, html: '<b>x</b>', attachments: [{ filename: 'f.pdf', contentType: 'application/pdf', size: 10, content: Buffer.from('x') }] }, 'INBOX');
  assert.equal(first.text.length, m.TEXT_LIMIT);
  assert.equal(first.next_text_offset, m.TEXT_LIMIT);
  assert.equal(first.untrusted, true);
  assert.ok(!('html' in first));
  assert.deepEqual(first.attachments, [{ filename: 'f.pdf', content_type: 'application/pdf', size: 10 }]);
  const rest = m.messageBody({ uid: 3, text }, 'INBOX', { offset: first.next_text_offset });
  assert.equal(rest.text.length, 10);
  assert.equal(rest.next_text_offset, null);
});

test('draft fields: one line each, no Bcc, plain text', () => {
  assert.deepEqual(m.draftFields({ to: 'a@example.com', subject: 'Hi', text: 'Line 1\nLine 2', bcc: 'x@evil.example' }),
    { to: 'a@example.com', subject: 'Hi', text: 'Line 1\nLine 2' });
  assert.throws(() => m.draftFields({ subject: 'Hi\r\nBcc: x@evil.example' }), /single line/);
  assert.throws(() => m.draftFields({ to: 'a@example.com\nCc: b@example.com' }), /single line/);
  assert.throws(() => m.draftFields({ text: { html: '<b>' } }), /plain text/);
});

test('a reply draft is threaded and gets a Re: subject unless one is given', () => {
  const original = { messageId: '<m2@x>', references: ['<m1@x>'], subject: 'Offsite' };
  assert.deepEqual(m.replyHeaders(original, {}), { inReplyTo: '<m2@x>', references: ['<m1@x>', '<m2@x>'], subject: 'Re: Offsite' });
  assert.equal(m.replyHeaders({ ...original, subject: 'RE: Offsite' }, {}).subject, 'RE: Offsite');
  assert.equal(m.replyHeaders(original, { subject: 'Mine' }).subject, 'Mine');
  assert.deepEqual(m.replyHeaders({ messageId: '<m3@x>', references: '<a@x> <b@x>', subject: 'S' }, {}).references, ['<a@x>', '<b@x>', '<m3@x>']);
});

test('parameters are checked', () => {
  assert.equal(m.folderParam(undefined), 'INBOX');
  assert.equal(m.folderParam('Archive/2026'), 'Archive/2026');
  assert.throws(() => m.folderParam('INBOX\r\nA1 DELETE INBOX'), /Invalid folder/);
  assert.equal(m.limitParam('500'), m.LIST_MAX);
  assert.throws(() => m.limitParam('-1'));
  assert.throws(() => m.uidParam('1:*'), /Invalid message uid/);
  assert.equal(m.uidParam('42'), 42);
});

test('folders are flattened with their special use', () => {
  const folders = m.folderList([
    { name: 'INBOX', path: 'INBOX', flags: [], children: [{ name: 'Receipts', path: 'INBOX.Receipts', flags: [], children: [] }] },
    { name: 'Sent', path: 'Sent', flags: ['\\Sent'], children: [] }
  ]);
  assert.deepEqual(folders.map(f => [f.path, f.special]), [['INBOX', 'inbox'], ['INBOX.Receipts', undefined], ['Sent', 'sent']]);
});
