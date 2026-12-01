const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { once } = require('node:events');
const { EmailManager } = require('../emailUtils');
const { WebmailPageError, webmailListOptions, webmailReadSignal } = require('../server/lib/webmailPagination');
const { createImapMailbox } = require('./support/webmailImap');

const account = { id: 9, linked_user_id: 14 };
function mailbox(rows, overrides = {}) {
  const fixture = createImapMailbox({ rows, ...overrides });
  const manager = Object.create(EmailManager.prototype);
  manager.crypto = { key: Buffer.from('synthetic-only-cursor-key') };
  manager.connectToMailbox = fixture.connectToMailbox;
  const page = (options = {}, owner = account) => manager.fetchEmails(owner, { page: true, limit: 2, ...options });
  return { fixture, manager, page };
}
function rows(uids) {
  return uids.map(uid => ({ uid, subject: `Notice ${uid}`, text: 'Receipt' }));
}
const ids = page => page.emails.map(email => email.uid);
const withStatus = expected => err => err instanceof WebmailPageError && err.status === expected;

test('legacy list keeps its array; opt-in page options validate exact range and cursor', async () => {
  const { manager } = mailbox(rows([5, 8]));
  assert.deepEqual((await manager.fetchEmails(account)).map(row => row.uid), [5, 8]);
  assert.deepEqual(webmailListOptions({}), { mailbox: 'INBOX', limit: 50 });
  assert.equal(webmailListOptions({ page: 'true', limit: '200' }).limit, 200);
  for (const query of [
    { page: 'true', limit: '0' }, { page: 'true', limit: '201' }, { page: 'true', limit: '2x' },
    { page: 'true', limit: ['2'] }, { page: 'typo' }, { page: 'true', mailbox: ['INBOX'] },
    { page: 'true', cursor: '' }, { cursor: 'something' }
  ]) assert.throws(() => webmailListOptions(query), withStatus(400));
});

test('date order inside a page, inclusive UID continuation and later arrivals', async () => {
  const records = rows([2, 11, 21, 42, 81]);
  records.find(row => row.uid === 42).date = new Date('2026-01-01');
  const { page, fixture } = mailbox(records);
  const first = await page();
  assert.deepEqual(ids(first), [42, 81]);
  assert.equal(typeof first.nextCursor, 'string');
  assert.equal(first.nextCursor.length, 60);
  fixture.rows.push(...rows([100]));
  fixture.rows.splice(fixture.rows.findIndex(row => row.uid === 21), 1);
  const last = await page({ cursor: first.nextCursor });
  assert.deepEqual(ids(last), [11, 2]);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(ids(await page({ cursor: first.nextCursor })), [11, 2]);
  assert.equal(fixture.closed, 3);
});

test('traverse 2,049 gapped UIDs exactly once with 200 headers per page and bounded IMAP responses', async () => {
  const expected = Array.from({ length: 2049 }, (_, index) => 3000000000 + 211 * index);
  const { page, fixture } = mailbox(rows(expected));
  const observed = [];
  let cursor;
  do {
    const result = await page({ limit: 200, cursor });
    assert.ok(result.emails.length <= 200);
    observed.push(...ids(result));
    cursor = result.nextCursor;
    assert.ok(fixture.closed <= 11);
  } while (cursor !== null);
  assert.deepEqual(observed, expected.reverse());
  assert.equal(fixture.closed, 11);
  assert.equal(Math.max(...fixture.searches.map(call => call.returned)), 512);
  assert.equal(Math.max(...fixture.fetches.map(uids => uids.length)), 200);
});

for (const esearch of [true, false]) {
  test(`sparse text search jumps UID gaps, true last page, ESEARCH=${esearch}`, async () => {
    const records = rows(Array.from({ length: 2200 }, (_, index) => 50000 * (index + 1)));
    for (const index of [1, 801, 1650]) records[index].text = 'Special receipt';
    const { page, fixture } = mailbox(records, { esearch });
    const search = [['TEXT', 'Special']];
    const first = await page({ search, limit: 2 });
    const last = await page({ search, limit: 1, cursor: first.nextCursor });
    assert.deepEqual([...ids(first), ...ids(last)], [records[1650].uid, records[801].uid, records[1].uid]);
    assert.equal(last.nextCursor, null);
    assert.equal(fixture.searches.some(call => call.kind === 'ESEARCH MAX'), esearch);
    assert.deepEqual(await page({ search: [['TEXT', 'absent']] }), { emails: [], nextCursor: null });
  });
}

test('cursors bind to the member, account row, folder, search and UIDVALIDITY', async () => {
  const { page, fixture } = mailbox(rows([1, 8, 64]));
  const search = [['TEXT', 'receipt']];
  const first = await page({ search, mailbox: 'Archive' });
  const cursor = first.nextCursor;
  for (const [options, owner] of [
    [{ mailbox: 'Other' }, account], [{ search: [['TEXT', 'notice']] }, account],
    [{}, { ...account, linked_user_id: 15 }], [{}, { ...account, id: 11 }],
    [{ cursor: 'invalid' }, account]
  ]) await assert.rejects(() => page({ cursor, search, mailbox: 'Archive', ...options }, owner), withStatus(400));
  fixture.uidvalidity++;
  await assert.rejects(() => page({ cursor, search, mailbox: 'Archive' }), withStatus(409));
  assert.equal(fixture.closed, 7);
});

test('expunges between SEARCH and FETCH finish both modes and release IMAP', async () => {
  const { page, fixture, manager } = mailbox(rows([11, 21, 31, 41]));
  fixture.beforeFetch = uids => {
    fixture.rows = fixture.rows.filter(row => !uids.includes(row.uid));
    delete fixture.beforeFetch;
  };
  const result = await page();
  assert.deepEqual(ids(result), []);
  const older = await page({ cursor: result.nextCursor });
  assert.deepEqual(ids(older), [21, 11]);
  assert.equal(older.nextCursor, null);
  fixture.beforeFetch = () => { fixture.rows = []; };
  assert.deepEqual(await manager.fetchEmails(account), []);
  assert.equal(fixture.closed, 3);
});

test('UIDVALIDITY changing during a page discards the ambiguous result', async () => {
  const { page, fixture } = mailbox(rows([6, 8]));
  fixture.beforeFetch = (_uids, imap) => imap.emit('uidvalidity', 42);
  await assert.rejects(() => page(), withStatus(409));
  assert.equal(fixture.closed, 1);
});

test('UTF-8 header and body survive IMAP chunks that split a character', async () => {
  const subject = 'Bilan du café 📬';
  const text = 'Réunion à Göteborg.';
  const { page, manager } = mailbox([{ uid: 7, subject, text,
    chunkBytes(bytes) {
      // Split every byte, including multi-byte code points in both headers and body.
      return Array.from(bytes.keys(), index => bytes.subarray(index, index + 1));
    }
  }]);
  assert.equal((await page()).emails[0].subject, subject);
  const [full] = await manager.fetchEmails(account, { headersOnly: false });
  assert.equal(full.subject, subject);
  assert.equal(full.text, text);
});

test('a disconnected HTTP client cancels an in-flight page scan and stops later IMAP commands',
  { timeout: 3000 }, async t => {
    const { fixture, manager } = mailbox(rows(Array.from({ length: 2400 }, (_, i) => i + 1)), { esearch: false });
    let pending, observedStart, observedStop;
    const started = new Promise(resolve => { observedStart = resolve; });
    const stopped = new Promise(resolve => { observedStop = resolve; });
    fixture.onSearch = (uids, _imap, cb) => {
      if (fixture.searches.length === 1) return cb(null, uids);
      pending = cb;
      observedStart();
    };
    const server = http.createServer(async (_req, res) => {
      try {
        await manager.fetchEmails(account, { page: true, limit: 1, search: [['TEXT', 'absent']],
          signal: webmailReadSignal(res) });
        res.end();
      } catch (error) { observedStop(error); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(done => { server.close(done); server.closeAllConnections(); }));
    const controller = new AbortController();
    const request = assert.rejects(fetch(`http://127.0.0.1:${server.address().port}/`, { signal: controller.signal }),
      { name: 'AbortError' });
    await started;
    controller.abort();
    assert.equal((await stopped).name, 'AbortError');
    await request;
    pending(null, []);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.destroyed, 1);
    assert.equal(fixture.searches.length, 2);
    assert.equal(fixture.fetches.length, 0);
  });

test('a closed IMAP socket interrupts an unanswered SEARCH and frees the connection',
  { timeout: 1000 }, async () => {
    const { fixture, page } = mailbox(rows([7]));
    fixture.onSearch = (_uids, imap) => queueMicrotask(() => imap.emit('close', false));
    await assert.rejects(page(), /IMAP connection closed/);
    assert.equal(fixture.destroyed, 1);
    assert.equal(fixture.fetches.length, 0);
  });
