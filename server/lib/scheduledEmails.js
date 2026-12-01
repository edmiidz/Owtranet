/**
 * Scheduled webmail sends — shared between the API (server.js)
 * and the worker (server/cron/scheduledEmailSender.js).
 *
 * A scheduled_emails row is a fully-composed message. Lifecycle:
 *   scheduled → sending → sent
 *                      ↘ scheduled (definitive temporary rejection; bounded retries)
 *                      ↘ failed
 *                      ↘ delivery_unknown (confirmation unavailable)
 *   scheduled|failed → cancelled (user) or connection_changed (mailbox access revoked)
 *
 * scheduled_at and sent_at are UTC wall-clock strings. MySQL maintains
 * updated_at in its session time zone.
 */

const { DEFAULT_EMAIL_PROVIDER } = require('./emailProvider');

const CONNECTION_CHANGED = 'Mailbox access changed. Compose a new message from your current mailbox.';
// Each composite foreign key clears permanently on loss of its original
// authorization. The row keeps its author and source mailbox for history.
const MAILBOX_AVAILABLE = `a.linked_user_id = u.id AND (a.connection_readiness=1 OR (a.connection_readiness=2 AND a.service_auth_owner_id=u.id))
  AND COALESCE(NULLIF(u.active_mail_provider, 'instance_default'), ?) = 'self_hosted'
  AND u.active_mail_provider IS NOT NULL`;
const QUEUE_CONNECTION = `LEFT JOIN users u ON u.id = s.user_id AND u.id = s.bound_member_id
   AND u.active_mail_provider = s.bound_provider
  LEFT JOIN server_email_accounts a ON a.id = s.email_account_id AND a.id = s.bound_mailbox_id
   AND a.linked_user_id = s.bound_mailbox_owner_id AND a.connection_readiness = s.bound_mailbox_ready AND ${MAILBOX_AVAILABLE}`;
const LOST_CONNECTION = "s.status IN ('scheduled','failed') AND a.id IS NULL";

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MINUTES = 5;
const STALE_SENDING_MINUTES = 10; // a 'sending' row older than this was orphaned by a crash
const MIN_LEAD_SECONDS = 60;      // must be at least a minute out
const MAX_LEAD_DAYS = 365;

/** JS Date → 'YYYY-MM-DD HH:MM:SS' in UTC, for DATETIME columns. */
function toMysqlUtc(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Validate a client-supplied schedule time. Returns { date } or { error }.
 * Accepts anything Date can parse (the client sends an ISO string).
 */
function parseScheduledAt(value, now = new Date()) {
  if (value === undefined || value === null || value === '') return { error: 'scheduled_at is required' };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { error: 'scheduled_at is not a valid date' };
  const leadMs = date.getTime() - now.getTime();
  if (leadMs < MIN_LEAD_SECONDS * 1000) return { error: 'Scheduled time must be at least a minute in the future' };
  if (leadMs > MAX_LEAD_DAYS * 86400 * 1000) return { error: `Scheduled time must be within ${MAX_LEAD_DAYS} days` };
  return { date };
}

/** Columns returned to the client. Dates come back as ISO-8601 UTC strings. */
const SELECT_COLS = `
  s.id, s.user_id, s.email_account_id, s.to_addr, s.cc, s.bcc, s.subject, s.text_body,
  s.attachments, IF(${LOST_CONNECTION}, 'connection_changed', s.status) AS status,
  s.attempts, IF(${LOST_CONNECTION}, ?, s.last_error) AS last_error, s.message_id,
  DATE_FORMAT(s.scheduled_at, '%Y-%m-%dT%H:%i:%sZ') AS scheduled_at,
  DATE_FORMAT(s.sent_at,      '%Y-%m-%dT%H:%i:%sZ') AS sent_at,
  DATE_FORMAT(s.created_at,   '%Y-%m-%dT%H:%i:%sZ') AS created_at`;

function normalizeRow(row) {
  if (!row) return row;
  let attachments = row.attachments;
  if (typeof attachments === 'string') {
    try { attachments = JSON.parse(attachments); } catch { attachments = []; }
  }
  return { ...row, attachments: Array.isArray(attachments) ? attachments : [] };
}

function clientRow(row) {
  if (!row) return row;
  const normalized = normalizeRow(row);
  return { ...normalized, attachments: normalized.attachments.map(({ filename, contentType, size }) =>
    ({ filename, contentType, size })) };
}

async function insertScheduledEmail(db, { userId, emailAccountId, to, cc, bcc, subject, text, html, attachments, scheduledAt }) {
  const [result] = await db.execute(
    `INSERT INTO scheduled_emails
       (user_id, email_account_id, bound_mailbox_id, bound_mailbox_owner_id, bound_mailbox_ready, bound_member_id, bound_provider,
        to_addr, cc, bcc, subject, text_body, html_body, attachments, scheduled_at, status)
     SELECT u.id, a.id, a.id, a.linked_user_id, a.connection_readiness, u.id, u.active_mail_provider, ?, ?, ?, ?, ?, ?, ?, ?, 'scheduled'
       FROM users u JOIN server_email_accounts a ON a.id = ?
      WHERE u.id = ? AND ${MAILBOX_AVAILABLE}`,
    [to, cc || null, bcc || null, subject, text || '', html || '',
     JSON.stringify(attachments || []), toMysqlUtc(scheduledAt), emailAccountId, userId, DEFAULT_EMAIL_PROVIDER]
  );
  return result.affectedRows === 1 ? result.insertId : null;
}

/** Queued, in-flight, unresolved, and recent successful sends. */
async function listForUser(db, userId) {
  const [rows] = await db.execute(
    `SELECT ${SELECT_COLS}
       FROM scheduled_emails s ${QUEUE_CONNECTION}
      WHERE s.user_id = ?
        AND (s.status IN ('scheduled','sending','failed','delivery_unknown','connection_changed')
             OR (s.status = 'sent' AND s.sent_at >= UTC_TIMESTAMP() - INTERVAL 7 DAY))
      ORDER BY FIELD(status,'sending','scheduled','delivery_unknown','connection_changed','failed','sent'), s.scheduled_at ASC`,
    [CONNECTION_CHANGED, DEFAULT_EMAIL_PROVIDER, userId]
  );
  return rows.map(normalizeRow);
}

async function getForUser(db, id, userId) {
  const [rows] = await db.execute(
    `SELECT ${SELECT_COLS} FROM scheduled_emails s ${QUEUE_CONNECTION} WHERE s.id = ? AND s.user_id = ?`,
    [CONNECTION_CHANGED, DEFAULT_EMAIL_PROVIDER, id, userId]
  );
  return normalizeRow(rows[0]);
}

/** Cancel a queued/failed send. Returns true if a row changed. */
async function cancelForUser(db, id, userId) {
  const [r] = await db.execute(
    `UPDATE scheduled_emails SET status = 'cancelled'
      WHERE id = ? AND user_id = ? AND status IN ('scheduled','failed')`,
    [id, userId]
  );
  return r.affectedRows === 1;
}

/** Move a queued/failed send to a new time. Returns true if a row changed. */
async function rescheduleForUser(db, id, userId, scheduledAt) {
  const [r] = await db.execute(
    `UPDATE scheduled_emails s ${QUEUE_CONNECTION}
        SET s.scheduled_at = ?, s.status = 'scheduled', s.attempts = 0, s.last_error = NULL
      WHERE s.id = ? AND s.user_id = ? AND s.status IN ('scheduled','failed') AND a.id IS NOT NULL`,
    [DEFAULT_EMAIL_PROVIDER, toMysqlUtc(scheduledAt), id, userId]
  );
  return r.affectedRows === 1;
}

/**
 * Atomically take ownership of a row for sending. Returns true if we got it.
 * Recheck due time in case a member just rescheduled the message.
 */
async function claim(db, id) {
  const [r] = await db.execute(
    `UPDATE scheduled_emails SET status = 'sending', attempts = attempts + 1
      WHERE id = ? AND status = 'scheduled' AND scheduled_at <= UTC_TIMESTAMP()`, [id]
  );
  return r.affectedRows === 1;
}

async function claimForUser(db, id, userId) {
  const [r] = await db.execute(
    `UPDATE scheduled_emails SET status = 'sending', attempts = attempts + 1
      WHERE id = ? AND user_id = ? AND status IN ('scheduled','failed')`, [id, userId]
  );
  return r.affectedRows === 1;
}

/** Rows whose time has come. */
async function findDue(db, limit = 20) {
  const [rows] = await db.query(
    `SELECT id FROM scheduled_emails
      WHERE status = 'scheduled' AND scheduled_at <= UTC_TIMESTAMP()
      ORDER BY scheduled_at ASC LIMIT ${Number(limit)}`
  );
  return rows.map(r => r.id);
}

// Discover candidates without write locks. Acquire the primary row lock before
// updating the status index, in the same order as the sender recording delivery.
// Recheck the predicate under that lock because a candidate may have finished.
async function markQueueRows(db, status, reason, predicate, values, bounded = false) {
  const [rows] = await db.execute(
    `SELECT id FROM scheduled_emails WHERE ${predicate} ORDER BY id${bounded ? ' LIMIT 100' : ''}`,
    values
  );
  let affected = 0;
  for (let start = 0; start < rows.length; start += 100) {
    const ids = rows.slice(start, start + 100).map(row => row.id);
    const placeholders = ids.map(() => '?').join(',');
    const [result] = await db.execute(
      `UPDATE scheduled_emails FORCE INDEX (PRIMARY) SET status = ?, last_error = ?
        WHERE id IN (${placeholders}) AND ${predicate} ORDER BY id`,
      [status, reason, ...ids, ...values]
    );
    affected += result.affectedRows;
  }
  return affected;
}

/** A stale attempt may already have reached SMTP, including attempts from older workers. */
async function markStaleDeliveryUnknown(db) {
  return markQueueRows(db, 'delivery_unknown',
    'Sending stopped before delivery was recorded. Verify delivery before sending again.',
    "status = 'sending' AND updated_at < CURRENT_TIMESTAMP - INTERVAL ? MINUTE", [STALE_SENDING_MINUTES]);
}

// The foreign keys clear immediately on revocation. Persist the visible state
// even for far-future messages and failed sends that will never become due.
async function markChangedConnections(db) {
  return markQueueRows(db, 'connection_changed', CONNECTION_CHANGED,
    `status IN ('scheduled','failed')
      AND (bound_member_id IS NULL OR bound_mailbox_id IS NULL
           OR (bound_provider = 'instance_default' AND ? <> 'self_hosted'))`,
    [DEFAULT_EMAIL_PROVIDER], true);
}

// Nodemailer can report a timeout or a disconnect as CONN even after DATA.
// Retry only a complete negative SMTP reply to a known submission command,
// or a socket error explicitly raised by the OS connect operation.
function submissionFailure(error) {
  if (error?.code === 'ESOCKET' && error.syscall === 'connect') return 'retry';
  const code = error?.responseCode;
  const command = error?.command;
  if (Number.isInteger(code) && code >= 400 && code < 600 &&
      /^(?:AUTH(?: \S+)?|DATA|EHLO|HELO|MAIL FROM|RCPT TO|STARTTLS)$/.test(command) &&
      typeof error.response === 'string' && error.response.startsWith(`${code} `)) {
    return code < 500 ? 'retry' : 'failed';
  }
  return 'delivery_unknown';
}

/**
 * Send one claimed row. The caller must have claimed it (status = 'sending').
 * SMTP failures return their outcome. Database failures may throw.
 *
 * @param db           mysql2 pool
 * @param emailManager instance of EmailManager from ../../emailUtils
 * @param id           scheduled_emails.id
 */
async function sendClaimed(db, emailManager, id) {
  // The original sending claim is already durable. Serialize SMTP with mailbox
  // relinks and member/provider changes; a worker crash still leaves that claim
  // for delivery_unknown recovery.
  const connection = await db.getConnection();
  let result;
  try {
    await connection.beginTransaction();
    result = await sendWithLockedConnection(connection, emailManager, id);
    await connection.commit();
  } catch (err) {
    try { await connection.rollback(); } catch { connection.destroy(); }
    if (result?.outcome === 'sent') {
      // The commit may already be durable. Otherwise the durable sending claim
      // ages into delivery_unknown. Neither case permits another submission.
      console.error('Could not confirm scheduled email commit', id, err.code || err.message);
      return { id, outcome: 'delivery_unknown', error: 'SMTP accepted this message, but Owtranet could not confirm the database commit. Verify delivery before sending again.' };
    }
    throw err;
  } finally {
    connection.release();
  }
  return result;
}

async function sendWithLockedConnection(db, emailManager, id) {
  const [rows] = await db.execute(
    `SELECT s.*, a.id AS authorized_account_id, a.email_address, a.server_username, a.email_password_encrypted
       FROM scheduled_emails s ${QUEUE_CONNECTION}
      WHERE s.id = ? AND s.status = 'sending' FOR UPDATE`,
    [DEFAULT_EMAIL_PROVIDER, id]
  );
  const row = rows[0];
  if (!row) return { id, outcome: 'skipped', error: 'row not in sending state' };

  const markUnknown = async (message, messageId = null) => {
    await db.execute(
      `UPDATE scheduled_emails
          SET status = 'delivery_unknown', last_error = ?, message_id = COALESCE(?, message_id)
        WHERE id = ? AND status IN ('sending','delivery_unknown') AND attempts = ?`,
      [message, messageId, id, row.attempts]
    );
    return { id, outcome: 'delivery_unknown', error: message };
  };

  if (!row.authorized_account_id) {
    await db.execute(
      `UPDATE scheduled_emails SET status = 'connection_changed', last_error = ?
        WHERE id = ? AND status = 'sending' AND attempts = ?`,
      [CONNECTION_CHANGED, id, row.attempts]
    );
    return { id, outcome: 'connection_changed', error: CONNECTION_CHANGED };
  }

  const attachments = normalizeRow(row).attachments.map(a => ({
    filename: a.filename || 'attachment',
    path: a.path,
    contentType: a.contentType || 'application/octet-stream'
  }));

  let result;
  try {
    // Same shape the immediate-send route hands to sendEmail (a server_email_accounts row).
    const emailConfig = {
      id: row.email_account_id,
      email_address: row.email_address,
      server_username: row.server_username,
      email_password_encrypted: row.email_password_encrypted
    };
    result = await emailManager.sendEmail(emailConfig, {
      to: row.to_addr,
      cc: row.cc || undefined,
      bcc: row.bcc || undefined,
      subject: row.subject,
      text: row.text_body || '',
      html: row.html_body || undefined,
      attachments
    });
  } catch (err) {
    const outcome = submissionFailure(err);
    if (outcome === 'delivery_unknown') {
      return markUnknown('Owtranet could not confirm whether SMTP accepted this message. Verify delivery before sending again.');
    }
    const message = String(err.message || err).slice(0, 2000);
    const willRetry = outcome === 'retry' && row.attempts < MAX_ATTEMPTS;
    await db.execute(
      `UPDATE scheduled_emails
          SET status = ?, last_error = ?,
              scheduled_at = IF(?, UTC_TIMESTAMP() + INTERVAL ? MINUTE, scheduled_at)
        WHERE id = ? AND status IN ('sending','delivery_unknown') AND attempts = ?`,
      [willRetry ? 'scheduled' : 'failed', message, willRetry ? 1 : 0, RETRY_DELAY_MINUTES, id, row.attempts]
    );
    return { id, outcome: willRetry ? 'retry' : 'failed', error: message, attempts: row.attempts };
  }

  const messageId = result.messageId ? String(result.messageId).slice(0, 255) : null;
  try {
    await db.execute(
      `UPDATE scheduled_emails SET status = 'sent', sent_at = UTC_TIMESTAMP(), message_id = ?, last_error = NULL
        WHERE id = ? AND status IN ('sending','delivery_unknown') AND attempts = ?`,
      [messageId, id, row.attempts]
    );
  } catch (err) {
    const message = 'SMTP accepted this message, but Owtranet could not record the send. Verify delivery before sending again.';
    console.error('Could not record accepted scheduled email', id, err.code || err.message);
    // Never go through the submission retry path after SMTP accepted the message.
    // If this write also fails, the worker will mark the stale attempt unresolved.
    return markUnknown(message, messageId);
  }
  return { id, outcome: 'sent', messageId: result.messageId, rejected: result.rejected };
}

module.exports = {
  MAX_ATTEMPTS,
  RETRY_DELAY_MINUTES,
  MIN_LEAD_SECONDS,
  toMysqlUtc,
  parseScheduledAt,
  insertScheduledEmail,
  listForUser,
  getForUser,
  cancelForUser,
  rescheduleForUser,
  claim,
  claimForUser,
  findDue,
  markStaleDeliveryUnknown,
  markChangedConnections,
  sendClaimed
};
