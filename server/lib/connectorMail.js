/**
 * Email for Connect your AI: what /api/v1/webmail/* returns to an AI assistant.
 *
 * The routes in server.js read the member's own self-hosted mailbox through
 * EmailManager (emailUtils.js); these helpers shape the result for a model:
 * plain text only, capped, attachments by name and size, never their bytes.
 *
 * Mail is the one thing the connector reads that outsiders write, so every
 * message carries `untrusted: true` and the tools say to treat its text as
 * data. See docs/CONNECT_YOUR_AI.md "Email".
 */

let decodeWords = s => s;
try {
  // libmime ships with mailparser (a dependency); fall back to raw headers.
  const libmime = require('libmime');
  decodeWords = s => libmime.decodeWords(s);
} catch (e) { /* keep raw */ }

const TEXT_LIMIT = 30000;          // characters of a message body returned at once
const LIST_DEFAULT = 20;
const LIST_MAX = 50;
const FOLDER_MAX = 200;

class MailRequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function header(value) {
  if (value === undefined || value === null) return '';
  const s = String(value);
  try { return decodeWords(s); } catch (e) { return s; }
}

function isUnread(flags) {
  return !(Array.isArray(flags) && flags.includes('\\Seen'));
}

/** One list or search result. */
function listItem(email, folder) {
  return {
    uid: email.uid,
    folder,
    date: email.date ? new Date(email.date).toISOString() : null,
    from: header(email.from),
    to: header(email.to),
    cc: header(email.cc) || undefined,
    subject: header(email.subject) || '(no subject)',
    unread: isUnread(email.flags),
    has_attachments: Array.isArray(email.attachments) && email.attachments.length > 0,
    message_id: email.messageId || undefined
  };
}

/** A whole message, its body cut to `limit` characters from `offset`. */
function messageBody(email, folder, { offset = 0, limit = TEXT_LIMIT } = {}) {
  const full = typeof email.text === 'string' ? email.text : '';
  const start = Math.max(0, Math.min(offset, full.length));
  const text = full.slice(start, start + limit);
  const end = start + text.length;
  return {
    uid: email.uid,
    folder,
    date: email.date ? new Date(email.date).toISOString() : null,
    from: header(email.from),
    to: header(email.to),
    cc: header(email.cc) || undefined,
    subject: header(email.subject) || '(no subject)',
    unread: isUnread(email.flags),
    message_id: email.messageId || undefined,
    in_reply_to: email.inReplyTo || undefined,
    text,
    text_offset: start,
    text_length: full.length,
    // Call again with text_offset = next_text_offset for the rest.
    next_text_offset: end < full.length ? end : null,
    attachments: (email.attachments || []).map(a => ({
      filename: a.filename || '(unnamed)',
      content_type: a.contentType || a.content_type || undefined,
      size: a.size
    })),
    untrusted: true
  };
}

function folderList(boxes) {
  const out = [];
  const walk = list => {
    for (const b of list || []) {
      if (out.length >= FOLDER_MAX) return;
      out.push({ name: b.name, path: b.path, special: specialUse(b) });
      walk(b.children);
    }
  };
  walk(boxes);
  return out;
}

function specialUse(box) {
  const flags = (box.flags || []).map(f => String(f).toLowerCase());
  for (const kind of ['inbox', 'sent', 'drafts', 'trash', 'junk', 'archive']) {
    if (flags.includes(`\\${kind}`)) return kind;
  }
  return box.path && box.path.toUpperCase() === 'INBOX' ? 'inbox' : undefined;
}

function folderParam(value) {
  if (value === undefined || value === null || value === '') return 'INBOX';
  if (typeof value !== 'string' || value.length > 200 || /[\r\n\0]/.test(value)) {
    throw new MailRequestError(400, 'Invalid folder name.');
  }
  return value;
}

function limitParam(value) {
  if (value === undefined || value === null || value === '') return LIST_DEFAULT;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new MailRequestError(400, 'limit must be a whole number from 1 to 50.');
  return Math.min(n, LIST_MAX);
}

function uidParam(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new MailRequestError(400, 'Invalid message uid.');
  return n;
}

// A draft's address and subject fields go into headers: one line each, so a
// newline can't add a header of its own (Bcc:, Reply-To:, …). No Bcc field at
// all: a hidden recipient is the easiest thing for an injected message to slip
// past the member when they review and send the draft.
const SINGLE_LINE = /^[^\r\n\0]*$/;

function draftFields(body) {
  const b = body && typeof body === 'object' ? body : {};
  const out = {};
  for (const key of ['to', 'cc', 'subject']) {
    if (b[key] === undefined || b[key] === null) continue;
    if (typeof b[key] !== 'string' || !SINGLE_LINE.test(b[key]) || b[key].length > 2000) {
      throw new MailRequestError(400, `${key} must be a single line of text.`);
    }
    out[key] = b[key];
  }
  if (b.text !== undefined && b.text !== null) {
    if (typeof b.text !== 'string' || b.text.length > 100000) throw new MailRequestError(400, 'text must be plain text, up to 100,000 characters.');
    out.text = b.text;
  }
  return out;
}

/** In-Reply-To / References and a "Re:" subject from the message being answered. */
function replyHeaders(original, fields) {
  const refs = [];
  const prior = original.references;
  if (Array.isArray(prior)) refs.push(...prior);
  else if (typeof prior === 'string' && prior.trim()) refs.push(...prior.trim().split(/\s+/));
  if (original.messageId) refs.push(original.messageId);
  const subject = header(original.subject) || '';
  return {
    inReplyTo: original.messageId || undefined,
    references: refs.length ? refs : undefined,
    subject: fields.subject !== undefined ? fields.subject
      : (/^re:/i.test(subject) ? subject : `Re: ${subject}`).replace(/[\r\n]+/g, ' ')
  };
}

module.exports = {
  MailRequestError,
  TEXT_LIMIT,
  LIST_MAX,
  listItem,
  messageBody,
  folderList,
  folderParam,
  limitParam,
  uidParam,
  draftFields,
  replyHeaders
};
