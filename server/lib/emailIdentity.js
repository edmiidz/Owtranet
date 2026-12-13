/**
 * Gmail-aware email lookup for sign-in, including alternate sign-in emails.
 *
 * Gmail ignores dots in the local part (jane.doe@gmail.com and
 * janedoe@gmail.com are the same mailbox) and anything after a "+".
 * Members don't reliably remember which spelling their account was created
 * with, so an exact string match locks them out.
 *
 * We still STORE the address exactly as entered (we deliberately do not use
 * express-validator's normalizeEmail()) — we only compare the
 * canonical form when the exact lookup misses.
 */

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

function splitEmail(email) {
  const at = String(email || '').trim().toLowerCase().lastIndexOf('@');
  if (at < 1) return null;
  const e = String(email).trim().toLowerCase();
  return { local: e.slice(0, at), domain: e.slice(at + 1) };
}

function isGmailAddress(email) {
  const p = splitEmail(email);
  return !!p && GMAIL_DOMAINS.has(p.domain);
}

/** Canonical form: lowercase; for Gmail, drop dots and +tag, fold googlemail→gmail. */
function canonicalEmail(email) {
  const p = splitEmail(email);
  if (!p) return String(email || '').trim().toLowerCase();
  if (!GMAIL_DOMAINS.has(p.domain)) return `${p.local}@${p.domain}`;
  const local = p.local.split('+')[0].replace(/\./g, '');
  return `${local}@gmail.com`;
}

// SQL expression producing the canonical Gmail local part of `col`.
const canonicalLocalSql = (col) =>
  `REPLACE(SUBSTRING_INDEX(SUBSTRING_INDEX(LOWER(${col}), '@', 1), '+', 1), '.', '')`;

/**
 * Run `sql`, treating a missing user_alternate_emails table (migration not yet
 * applied) as "no rows", so sign-in keeps working on an older database.
 */
async function queryAlternates(db, sql, params) {
  try {
    const [rows] = await db.execute(sql, params);
    return rows;
  } catch (err) {
    if (err && err.code === 'ER_NO_SUCH_TABLE') return [];
    throw err;
  }
}

async function usersById(db, columns, id) {
  const [rows] = await db.execute(`SELECT ${columns} FROM users WHERE id = ?`, [id]);
  return rows;
}

/**
 * Find users whose personal email (optionally company_email), or one of their
 * alternate sign-in emails (user_alternate_emails), matches `email`.
 *
 * Order: exact match on users.email (+ company_email), then exact match on an
 * alternate email, then — for Gmail only — a dot/+tag-insensitive match on
 * either. Returns [] if the fallback is ambiguous (more than one account), so
 * we never sign someone into the wrong account.
 *
 * @param {object} db         mysql2/promise pool
 * @param {string} email      address as typed
 * @param {object} [opts]
 * @param {string} [opts.columns='*']           SELECT list
 * @param {boolean} [opts.includeCompanyEmail]  also match users.company_email exactly
 */
async function findUsersByEmail(db, email, { columns = '*', includeCompanyEmail = false } = {}) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return [];

  const exactSql = includeCompanyEmail
    ? `SELECT ${columns} FROM users WHERE email = ? OR company_email = ?`
    : `SELECT ${columns} FROM users WHERE email = ?`;
  const [exact] = await db.execute(exactSql, includeCompanyEmail ? [e, e] : [e]);
  if (exact.length > 0) return exact;

  const alt = await queryAlternates(db,
    'SELECT user_id FROM user_alternate_emails WHERE email = ?', [e]);
  if (alt.length > 0) {
    console.log(`[EMAIL-MATCH] ${e} is an alternate sign-in email of user ${alt[0].user_id}`);
    return usersById(db, columns, alt[0].user_id);
  }

  if (!isGmailAddress(e)) return [];

  const canonicalLocal = canonicalEmail(e).split('@')[0];
  const gmailDomain = (col) => `SUBSTRING_INDEX(LOWER(${col}), '@', -1) IN ('gmail.com', 'googlemail.com')`;
  const [fuzzyPrimary] = await db.execute(
    `SELECT id FROM users WHERE ${gmailDomain('email')} AND ${canonicalLocalSql('email')} = ?`,
    [canonicalLocal]
  );
  const fuzzyAlt = await queryAlternates(db,
    `SELECT user_id AS id FROM user_alternate_emails WHERE ${gmailDomain('email')} AND ${canonicalLocalSql('email')} = ?`,
    [canonicalLocal]
  );
  const ids = [...new Set([...fuzzyPrimary, ...fuzzyAlt].map(r => r.id))];
  if (ids.length === 1) {
    console.log(`[EMAIL-MATCH] ${e} matched user ${ids[0]} ignoring Gmail dots/+tag`);
    return usersById(db, columns, ids[0]);
  }
  if (ids.length > 1) {
    console.warn(`[EMAIL-MATCH] ${e} is ambiguous: ${ids.length} accounts share its Gmail canonical form — not matching`);
  }
  return [];
}

/** Lowercased, trimmed; null if it doesn't look like an address. */
function normalizeAlternateEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 255 ? e : null;
}

module.exports = { canonicalEmail, isGmailAddress, findUsersByEmail, normalizeAlternateEmail };
