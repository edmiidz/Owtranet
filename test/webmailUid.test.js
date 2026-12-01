const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { EmailManager } = require('../emailUtils');

// Exercise the production fetch and MIME parser with synthetic IMAP events.
function fetchFixture(emit, readOptions) {
  const imap = {
    ends: 0,
    fetch(uid, options) {
      assert.equal(uid, 7);
      assert.deepEqual(options, { bodies: '', struct: true });
      const fetch = new EventEmitter();
      queueMicrotask(() => emit(fetch));
      return fetch;
    },
    end() { this.ends++; }
  };
  const manager = Object.create(EmailManager.prototype);
  manager.connectToMailbox = async (_config, mailbox) => {
    assert.equal(mailbox, 'Drafts');
    return { imap };
  };
  return { imap, result: manager.fetchEmailByUid({}, 7, 'Drafts', readOptions) };
}

test('absent UID resolves to null so the webmail route can return 404 and release IMAP', async () => {
  const { imap, result } = fetchFixture(fetch => fetch.emit('end'));
  assert.equal(await result, null);
  assert.equal(imap.ends, 1);
});

test('a fetch ending during async parsing preserves a valid message and closes once', async () => {
  const { imap, result } = fetchFixture(fetch => {
    const message = new EventEmitter();
    const body = new EventEmitter();
    fetch.emit('message', message);
    message.emit('body', body);
    body.emit('data', Buffer.from('Subject: Synthetic note\r\n\r\nA short body.'));
    message.emit('attributes', { uid: 7, flags: [], date: new Date(0) });
    message.emit('end');
    fetch.emit('end');
  });
  const email = await result;
  assert.equal(email.uid, 7);
  assert.equal(email.subject, 'Synthetic note');
  assert.equal(email.text, 'A short body.');
  assert.equal(imap.ends, 1);
});

test('IMAP fetch error followed by end rejects and releases the connection once', async () => {
  const failure = new Error('Synthetic unavailable mailbox');
  const { imap, result } = fetchFixture(fetch => {
    fetch.emit('error', failure);
    fetch.emit('end');
  });
  await assert.rejects(result, failure);
  assert.equal(imap.ends, 1);
});

test('MCP reads keep attachment metadata and CID references; ordinary Webmail still receives the file', async () => {
  const bytes = Buffer.from([
    'Subject: Fixture', 'MIME-Version: 1.0', 'Content-Type: multipart/related; boundary=fixture', '',
    '--fixture', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '',
    '<p>café</p><img src="cid:icon">', '--fixture', 'Content-Type: image/png; name="icon.png"',
    'Content-Disposition: inline; filename="icon.png"', 'Content-Transfer-Encoding: base64',
    'Content-ID: <icon>', '', 'AQIDBA==', '--fixture--', ''
  ].join('\r\n'));
  const split = bytes.indexOf(Buffer.from('é')) + 1;
  for (const metadataOnly of [true, false]) {
    const { result } = fetchFixture(fetch => {
      const message = new EventEmitter(), stream = new EventEmitter();
      fetch.emit('message', message);
      message.emit('body', stream);
      stream.emit('data', bytes.subarray(0, split));
      stream.emit('data', bytes.subarray(split));
      message.emit('attributes', { uid: 7, flags: [], date: new Date(0) });
      message.emit('end');
      fetch.emit('end');
    }, { metadataOnly });
    const email = await result;
    assert.ok(email.html.includes('café'));
    assert.equal(email.attachments[0].filename, 'icon.png');
    assert.equal(email.attachments[0].size, 4);
    if (metadataOnly) {
      assert.ok(email.html.includes('cid:icon'));
      assert.equal(Object.hasOwn(email.attachments[0], 'content'), false);
    } else {
      assert.ok(email.html.includes('data:image/png;base64,'));
      assert.deepEqual(email.attachments[0].content, Buffer.from([1, 2, 3, 4]));
    }
  }
});
