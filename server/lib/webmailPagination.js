const { createHmac, timingSafeEqual } = require('node:crypto');

const WINDOW = 512;
const UINT32_MAX = 0xffffffff;

class WebmailPageError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function webmailReadSignal(res) {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.once('close', () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

function webmailListOptions({ mailbox = 'INBOX', limit = '50', page, cursor }) {
  if (page === undefined || page === 'false') {
    if (cursor !== undefined) throw new WebmailPageError(400, 'A cursor requires page=true.');
    return { mailbox, limit: parseInt(limit) };
  }
  if (page !== 'true' || typeof mailbox !== 'string' || !mailbox.trim() ||
      typeof limit !== 'string' || !/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 200 ||
      (cursor !== undefined && (typeof cursor !== 'string' || !/^[\w-]{60}$/.test(cursor)))) {
    throw new WebmailPageError(400, 'Invalid webmail page options.');
  }
  return { mailbox, limit: Number(limit), page: true, cursor };
}

// The signed payload contains a version, UIDVALIDITY, inclusive UID ceiling,
// and a sequence-number hint. None of its fields are a client contract.
function sign(key, context, payload) {
  return createHmac('sha256', key).update('owtranet/webmail/page/v1\0').update(context).update(payload).digest();
}

function encodeCursor(key, context, validity, upperUid, highSequence) {
  const payload = Buffer.alloc(13);
  payload[0] = 1;
  payload.writeUInt32BE(validity, 1);
  payload.writeUInt32BE(upperUid, 5);
  payload.writeUInt32BE(highSequence, 9);
  return Buffer.concat([payload, sign(key, context, payload)]).toString('base64url');
}

function decodeCursor(cursor, key, context, validity) {
  const bytes = typeof cursor === 'string' && /^[\w-]{60}$/.test(cursor) ? Buffer.from(cursor, 'base64url') : null;
  if (!bytes || bytes[0] !== 1 || !timingSafeEqual(bytes.subarray(13), sign(key, context, bytes.subarray(0, 13)))) {
    throw new WebmailPageError(400, 'Invalid cursor for this account, folder or search.');
  }
  if (bytes.readUInt32BE(1) !== validity) throw new WebmailPageError(409, 'Folder UIDs changed. Restart paging.');
  return { upperUid: bytes.readUInt32BE(5), highSequence: bytes.readUInt32BE(9) };
}

function imapSearch(imap, criteria) {
  return new Promise((resolve, reject) => imap.search(criteria, (err, uids) => err ? reject(err) : resolve(uids || [])));
}

// Walk sequence ranges backwards. A range contains at most WINDOW messages
// even in a mailbox with very sparse UIDs. The UID ceiling excludes arrivals
// and repeats as expunges shift older messages to lower sequence numbers.
async function selectPage(imap, box, account, { mailbox, search, limit, cursor, signal }, key) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new WebmailPageError(400, 'Page limit must be an integer from 1 to 200.');
  }
  const validity = box.uidvalidity;
  if (!Number.isInteger(validity) || validity <= 0 || validity > UINT32_MAX ||
      box.persistentUIDs === false || !Number.isInteger(box.uidnext) || box.uidnext < 1) {
    throw new WebmailPageError(409, 'This folder has no stable IMAP UID information.');
  }
  const context = JSON.stringify([account.linked_user_id, account.id, mailbox, search]);
  let { upperUid, highSequence } = cursor === undefined
    ? { upperUid: Math.min(UINT32_MAX, box.uidnext - 1), highSequence: box.messages.total }
    : decodeCursor(cursor, key, context, validity);
  const selected = [];
  let nextCursor = null;
  while (highSequence > 0 && upperUid > 0) {
    signal.throwIfAborted();
    highSequence = Math.min(highSequence, box.messages.total);
    if (!highSequence) break;
    const low = Math.max(1, highSequence - WINDOW + 1);
    const criteria = [...search, ['UID', `1:${upperUid}`]];
    const matches = await imapSearch(imap, [...criteria, `${low}:${highSequence}`]);
    signal.throwIfAborted();
    matches.sort((a, b) => b - a);
    const remaining = limit - selected.length;
    selected.push(...matches.slice(0, remaining));
    if (matches.length > remaining) {
      nextCursor = encodeCursor(key, context, validity, matches[remaining], highSequence);
      break;
    }
    if (matches.length) upperUid = matches.at(-1) - 1;
    highSequence = low - 1;
    // Jump over nonmatching older ranges when the mail server supports ESEARCH.
    // Other servers keep walking bounded sequence ranges to the oldest message.
    if (!matches.length && highSequence && imap.serverSupports('ESEARCH')) {
      const result = await new Promise((resolve, reject) => imap.seq.esearch(
        [...criteria, `1:${highSequence}`], ['MAX'], (err, data) => err ? reject(err) : resolve(data)
      ));
      highSequence = Math.min(highSequence, result?.max || 0);
    }
  }
  return { uids: selected, nextCursor };
}

module.exports = { WebmailPageError, imapSearch, selectPage, webmailListOptions, webmailReadSignal };
