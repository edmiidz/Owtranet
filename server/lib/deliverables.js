/**
 * Submitting a work report to the Contribution Tracker (`deliverables`).
 *
 * The one code path for automated submissions: POST /api/v1/deliverables uses
 * it, and a job running on the server should call submitDeliverable() too
 * rather than INSERT by itself, so retries are handled the same way.
 *
 * Retry safety: a submission may carry an `externalId`, the sender's own name
 * for the report. It is unique per OWNER (deliverables.external_id_owner):
 *   - for an API call, the user who owns the token (api_tokens.created_by), not
 *     the token. Regenerating a token makes a new api_tokens row with the same
 *     owner, so a retry with the new token still finds the first report.
 *   - for a job on the server, the System account (user 1).
 * Everything one owner sends shares one set of keys, so each sender should
 * start its keys with its own name ("timesheet:…").
 *
 * The unique index uniq_deliverables_external_id is what prevents duplicates;
 * the lookup before the INSERT only saves work.
 */
const EXTERNAL_ID_MAX = 191;
const SYSTEM_USER_ID = 1;
const MAX_ATTEMPTS = 3;

/**
 * Trimmed key, or null when the sender gave none. Throws on anything else: a
 * key that was silently ignored would let retries create duplicates.
 */
function normalizeExternalId(value) {
  if (value === undefined) return null;
  const key = typeof value === 'string' ? value.trim() : '';
  // Count characters as MySQL does (code points, not UTF-16 units).
  if (!key || [...key].length > EXTERNAL_ID_MAX) {
    throw new Error(`external_id must be a string of 1 to ${EXTERNAL_ID_MAX} characters`);
  }
  return key;
}

async function findByExternalId(db, ownerId, externalId) {
  const [rows] = await db.execute(
    `SELECT id, title, amount, status, type, nominee_user_id
       FROM deliverables WHERE external_id_owner = ? AND external_id = ?`,
    [ownerId, externalId]
  );
  if (!rows.length) return null;
  const d = rows[0];
  return {
    id: d.id,
    title: d.title,
    amount: d.amount === null ? null : Number(d.amount),
    status: d.status,
    category: d.type,
    nominee_user_id: d.nominee_user_id
  };
}

/** Ids of the tags with these names, creating the ones that don't exist. */
async function ensureTags(db, names, slugify) {
  const ids = new Set(); // two names can share a slug
  for (const name of names) {
    const slug = slugify(name);
    await db.execute('INSERT IGNORE INTO tags (name, slug) VALUES (?, ?)', [name, slug]);
    const [rows] = await db.execute('SELECT id FROM tags WHERE slug = ?', [slug]);
    if (rows.length) ids.add(rows[0].id);
  }
  return [...ids];
}

/** The deliverable and its tags, or nothing: a retry can't find half a report. */
async function insertDeliverable(db, row, tagIds) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const columns = Object.keys(row);
    const [result] = await connection.execute(
      `INSERT INTO deliverables (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      Object.values(row)
    );
    for (const tagId of tagIds) {
      await connection.execute(
        'INSERT INTO deliverable_tags (deliverable_id, tag_id) VALUES (?, ?)',
        [result.insertId, tagId]
      );
    }
    await connection.commit();
    return result.insertId;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

/**
 * Create a deliverable, or return the one already submitted under the same key.
 *
 * @param {object} deps
 * @param {object} deps.db mysql2/promise pool
 * @param {(md: string) => string} deps.markdownToHtml
 * @param {(name: string) => string} deps.slugify tag name → slug
 * @param {string} deps.baseCurrency
 * @param {object} report
 * @param {string} report.title
 * @param {string} report.content Markdown
 * @param {number} [report.amount] base currency; without it an admin sets the value
 * @param {number} report.nomineeUserId the member credited
 * @param {string} [report.date] YYYY-MM-DD, default today
 * @param {string[]} [report.tags]
 * @param {string} [report.category]
 * @param {string} [report.investmentCategory]
 * @param {string} [report.externalId]
 * @param {number} [report.externalIdOwner] required with externalId; see the top of this file
 * @returns {Promise<{duplicate: boolean, deliverable: {id, title, amount, status, category, nominee_user_id}}>}
 *   For a duplicate, `deliverable` is the stored row as it is now.
 */
async function submitDeliverable({ db, markdownToHtml, slugify, baseCurrency }, report) {
  const {
    title, content, nomineeUserId, date, tags = [],
    category = 'contribution', investmentCategory = 'cash', externalIdOwner
  } = report;
  const amount = report.amount || null;
  const externalId = normalizeExternalId(report.externalId);
  // The unique index ignores rows with a NULL in it, so a key needs an owner.
  if (externalId && !externalIdOwner) throw new Error('externalId needs externalIdOwner');

  for (let attempt = 1; ; attempt++) {
    if (externalId) {
      const existing = await findByExternalId(db, externalIdOwner, externalId);
      if (existing) return { duplicate: true, deliverable: existing };
    }

    const [settings] = await db.execute(
      'SELECT setting_value FROM investment_settings WHERE setting_key = ?',
      [`multiplier_${investmentCategory}`]
    );
    const riskMultiplier = settings.length > 0
      ? parseFloat(settings[0].setting_value)
      : (investmentCategory === 'sweat_equity' ? 2.0 :
         investmentCategory === 'cash' ? 2.8 : 1.0);
    const status = amount ? 'pending' : 'pending_review';
    const tagIds = await ensureTags(db, tags, slugify);

    try {
      const id = await insertDeliverable(db, {
        user_id: SYSTEM_USER_ID,
        nominee_user_id: nomineeUserId,
        title,
        content,
        content_html: markdownToHtml(content),
        amount,
        current_proposed_amount: amount,
        original_amount: amount,
        original_currency: baseCurrency,
        exchange_rate: 1.0,
        risk_multiplier: riskMultiplier,
        investment_category: investmentCategory,
        deliverable_date: date || new Date().toISOString().split('T')[0],
        status,
        type: category,
        is_draft: false,
        external_id: externalId,
        external_id_owner: externalId ? externalIdOwner : null
      }, tagIds);
      return { duplicate: false, deliverable: { id, title, amount, status, category, nominee_user_id: nomineeUserId } };
    } catch (error) {
      // The same key was inserted since the lookup (or MySQL broke a deadlock
      // between such inserts): go round again, where the lookup finds it.
      const lostRace = externalId && ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK'].includes(error.code);
      if (!lostRace || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}

module.exports = { submitDeliverable, normalizeExternalId, EXTERNAL_ID_MAX, SYSTEM_USER_ID };
