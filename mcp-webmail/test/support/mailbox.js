import { HOSTED_API_TOKEN, LOCAL_TOKEN, startLoopback } from './loopback.js';

export const INBOX_COUNT = 2048;
export const SHARED_UID = 10000 + 3 * (INBOX_COUNT - 1);
export const NESTED_FOLDER = 'Archive/Résumés & Plans';
export const SEARCH_TERM = 'café + 20% & notes';
const folders = [
  { name: 'INBOX', path: 'INBOX', flags: [], children: [] },
  { name: 'Archive', path: 'Archive', flags: [], children: [
    { name: 'Résumés & Plans', path: NESTED_FOLDER, flags: [], children: [] }
  ] },
  { name: 'Drafts', path: 'Drafts', flags: ['\\Drafts'], children: [] }
];

function record(owner, folder, uid) {
  const detailed = uid === SHARED_UID;
  const subject = folder === NESTED_FOLDER ? 'Archive dispatch' : 'Dispatch';
  const line = detailed ? SEARCH_TERM : 'Ordinary fixture message';
  return {
    uid, flags: [], date: new Date(Date.UTC(2025, 0, 1) + uid * 60000).toISOString(),
    from: 'dispatch@example.test', to: `${owner}@example.test`, cc: '', bcc: '',
    messageId: `<${owner}.${folder === 'INBOX' ? 'inbox' : 'other'}.${uid}@example.test>`,
    subject: `${subject} ${uid}`, text: `${folder} | ${owner} | ${line}`,
    html: '', attachments: []
  };
}

function mailbox(owner) {
  const inbox = Array.from({ length: INBOX_COUNT }, (_, index) => record(owner, 'INBOX', 10000 + 3 * index));
  const detailed = inbox.at(-1);
  detailed.text += '\nQuarterly dispatch, résumé and project schedule.'.repeat(1500);
  detailed.html = `<p>${detailed.text}</p>`;
  detailed.attachments = [{
    filename: 'schedule.txt', contentType: 'text/plain', size: 8192,
    content: { type: 'Buffer', data: Array(8192).fill(65) }
  }];
  return new Map([
    ['INBOX', inbox.reverse()], ['Archive', []], ['Drafts', []],
    [NESTED_FOLDER, [record(owner, NESTED_FOLDER, SHARED_UID)]]
  ]);
}

function header(message) {
  return { ...message, text: '', html: '', attachments: message.attachments.length ? [{ placeholder: true }] : [] };
}

// These routes mirror server.js wrappers and emailUtils.js headers, body and
// folder shapes. Only this in-memory fixture receives requests or saves drafts.
export async function startMailbox(t) {
  const calls = [];
  const accounts = new Map([['local', mailbox('local')], ['hosted', mailbox('hosted')]]);
  const credentials = new Map([[`Bearer ${LOCAL_TOKEN}`, 'local'], [`Bearer ${HOSTED_API_TOKEN}`, 'hosted']]);
  const origin = await startLoopback(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const owner = credentials.get(req.headers.authorization);
    const query = Object.fromEntries(url.searchParams);
    calls.push({ owner, method: req.method, path: url.pathname, query });
    const reply = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (!owner) return reply(401, { error: 'Fixture authentication required' });
    const boxes = accounts.get(owner);
    const folder = query.mailbox ?? 'INBOX';
    const rows = boxes.get(folder);
    if (!rows) return reply(404, { error: 'Folder not found' });
    if (req.method === 'GET') {
      if (url.pathname === '/api/webmail/mailboxes') return reply(200, { mailboxes: folders });
      if (url.pathname === '/api/webmail/inbox' || url.pathname === '/api/webmail/search') {
        const needle = query.q?.toLowerCase();
        const matched = needle
          ? rows.filter(row => `${row.subject}\n${row.text}`.toLowerCase().includes(needle))
          : rows;
        return reply(200, { emails: matched.slice(0, Number(query.limit ?? 50)).map(header) });
      }
      const uid = url.pathname.match(/^\/api\/webmail\/emails\/(\d+)$/)?.[1];
      const email = rows.find(row => row.uid === Number(uid));
      if (uid) return email ? reply(200, { email }) : reply(404, { error: 'Email not found' });
    }
    if (req.method === 'POST' && url.pathname === '/api/webmail/draft') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const draft = JSON.parse(body);
      const drafts = boxes.get('Drafts');
      const uid = drafts.length + 1;
      drafts.unshift({ ...record(owner, 'Drafts', uid), ...draft });
      return reply(200, { message: 'Draft saved successfully', draftId: `storage-${owner}-${uid}` });
    }
    return reply(404, { error: 'Unknown fixture route' });
  });
  return { origin, calls };
}
