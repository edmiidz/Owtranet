import assert from 'node:assert/strict';
import test from 'node:test';
import { openClient } from './support/loopback.js';
import { INBOX_COUNT, NESTED_FOLDER, SEARCH_TERM, SHARED_UID, startMailbox } from './support/mailbox.js';

const toolNames = ['create_draft', 'get_message', 'list_mailboxes', 'list_messages', 'search_messages'];

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5000 });
  assert.ok(!result.isError, result.content?.[0]?.text);
  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

test('public SDK clients use separate synthetic mailboxes on one upstream', { timeout: 30000 }, async t => {
  const api = await startMailbox(t);
  for (const mode of ['stdio', 'http']) {
    await t.test(mode, async t => {
      const owner = mode === 'stdio' ? 'local' : 'hosted';
      const { client } = await openClient(t, { mode, origin: api.origin });
      const firstCall = api.calls.length;
      assert.equal(client.getServerVersion().name, 'owtranet-webmail');
      assert.ok(client.getServerCapabilities().tools);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(tool => tool.name).sort(), toolNames);
      const folders = await call(client, 'list_mailboxes');
      const nested = folders.find(folder => folder.name === 'Archive').children[0].path;
      assert.equal(nested, NESTED_FOLDER);

      await t.test('folder paths and UIDs survive list/search/read, including a duplicate UID', async () => {
        const inbox = await call(client, 'list_messages');
        assert.equal(inbox.length, 50);
        assert.equal(inbox[0].uid, SHARED_UID);
        assert.equal(inbox[0].text, '');
        assert.deepEqual(inbox[0].attachments, [{ placeholder: true }]);
        const archive = await call(client, 'list_messages', { mailbox: nested, limit: 1 });
        const found = await call(client, 'search_messages', { query: SEARCH_TERM, mailbox: nested });
        assert.equal(found.length, 1);
        assert.deepEqual(archive, found);
        assert.equal(found[0].uid, inbox[0].uid);
        const fromInbox = await call(client, 'get_message', { uid: inbox[0].uid });
        const fromArchive = await call(client, 'get_message', { mailbox: nested, uid: found[0].uid });
        assert.match(fromArchive.text, /café \+ 20% & notes/);
        assert.ok(fromArchive.text.includes(nested));
        assert.notEqual(fromInbox.messageId, fromArchive.messageId);
        assert.equal(fromInbox.to, `${owner}@example.test`);
        assert.equal(fromArchive.to, `${owner}@example.test`);
        assert.ok(Buffer.byteLength(fromInbox.text) > 64 * 1024);
        assert.ok(fromInbox.html.startsWith('<p>'));
        assert.equal(fromInbox.attachments[0].filename, 'schedule.txt');
        assert.equal(fromInbox.attachments[0].size, 8192);
      });

      await t.test('empty results and the draft receipt-to-read workflow', async () => {
        assert.deepEqual(await call(client, 'list_messages', { mailbox: 'Drafts' }), []);
        assert.deepEqual(await call(client, 'search_messages', { query: 'no such fixture phrase' }), []);
        const draft = {
          to: 'first@example.test, second@example.test', cc: 'cc@example.test', bcc: 'bcc@example.test',
          subject: `Unsent ${owner} résumé`, text: 'Line one\nLine two ✓'
        };
        const receipt = await call(client, 'create_draft', draft);
        assert.equal(receipt.message, 'Draft saved successfully');
        assert.equal(typeof receipt.draftId, 'string');
        const matches = await call(client, 'search_messages', { mailbox: 'Drafts', query: draft.subject });
        assert.equal(matches.length, 1);
        const saved = await call(client, 'get_message', { mailbox: 'Drafts', uid: matches[0].uid });
        for (const [key, value] of Object.entries(draft)) assert.equal(saved[key], value);
        assert.notEqual(receipt.draftId, String(saved.uid));
      });

      await t.test('24 bounded reads over a 2048-message inbox, four calls per batch', async t => {
        const before = api.calls.length;
        let payloadBytes = 0;
        const started = performance.now();
        for (let batch = 0; batch < 6; batch++) {
          const [listed, found, detail, empty] = await Promise.all([
            call(client, 'list_messages', { limit: 200 }),
            call(client, 'search_messages', { query: 'dispatch', limit: 200 }),
            call(client, 'get_message', { uid: SHARED_UID }),
            call(client, 'list_messages', { mailbox: 'Archive' })
          ]);
          assert.equal(listed.length, 200);
          assert.deepEqual(listed, found);
          assert.deepEqual(listed.map(row => row.uid),
            Array.from({ length: 200 }, (_, index) => SHARED_UID - 3 * index));
          assert.equal(detail.uid, SHARED_UID);
          assert.deepEqual(empty, []);
          payloadBytes += Buffer.byteLength(JSON.stringify([listed, found, detail, empty]));
        }
        const elapsed = performance.now() - started;
        assert.equal(api.calls.length - before, 24);
        t.diagnostic(`${INBOX_COUNT} messages, 24 calls, concurrency 4, ${payloadBytes} normalized JSON bytes, ` +
          `${elapsed.toFixed(1)} ms, ${(24000 / elapsed).toFixed(1)} calls/s (local synthetic run)`);
      });

      await t.test('rows supply their own mailbox and attachments carry metadata', async t => {
        const [listed] = await call(client, 'list_messages', { mailbox: nested, limit: 1 });
        const [found] = await call(client, 'search_messages', { query: SEARCH_TERM, mailbox: nested, limit: 1 });
        const detail = await call(client, 'get_message', { mailbox: 'INBOX', uid: SHARED_UID });
        t.diagnostic(JSON.stringify({ listMailbox: listed.mailbox ?? null, searchMailbox: found.mailbox ?? null,
          detailMailbox: detail.mailbox ?? null, attachmentHasContent: Object.hasOwn(detail.attachments[0], 'content') }));
        assert.equal(listed.mailbox, nested);
        assert.equal(found.mailbox, nested);
        assert.equal(detail.mailbox, 'INBOX');
        assert.ok(!Object.hasOwn(detail.attachments[0], 'content'));
        const reread = await call(client, 'get_message', { uid: found.uid, mailbox: found.mailbox });
        assert.equal(reread.messageId, found.messageId);
      });
      const calls = api.calls.slice(firstCall);
      assert.ok(calls.every(entry => entry.owner === owner));
      assert.deepEqual(calls.filter(entry => entry.method !== 'GET').map(entry => entry.path), ['/api/webmail/draft']);
    });
  }
});
