const { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } = require('node:crypto');
const { canSignIn } = require('./sessionAuth');

const lifetimeMinutes = 15;
const maxAttempts = 5;

function hashLink(token) {
  return createHash('sha256').update(token).digest('hex');
}

function digestOtp(challengeId, userId, version, otp) {
  return createHmac('sha256', process.env.JWT_SECRET)
    .update(['owtranet/email-login/otp/v1', challengeId, String(userId), String(version), otp].join('\0'))
    .digest();
}

async function createEmailChallenge(db, user, ip, agent) {
  const challengeId = randomBytes(16).toString('hex');
  const token = randomBytes(32).toString('hex');
  const otp = randomInt(1_000_000).toString().padStart(6, '0');
  await db.execute(
    `INSERT INTO email_auth_tokens
       (user_id, session_version, challenge_id, token_hash, otp_digest, attempts_remaining, expires_at, ip_address, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, TIMESTAMPADD(MINUTE, ?, NOW()), ?, ?)`,
    [user.id, user.session_version, challengeId, hashLink(token),
     digestOtp(challengeId, user.id, user.session_version, otp), maxAttempts, lifetimeMinutes, ip || null, agent || null]
  );
  return { challengeId, token, otp };
}

function validEmailCredential({ token, otp, challengeId }) {
  if (token !== undefined) {
    return typeof token === 'string' && /^[a-f0-9]{64}$/.test(token) && otp === undefined && challengeId === undefined;
  }
  return typeof challengeId === 'string' && /^[a-f0-9]{32}$/.test(challengeId) &&
    typeof otp === 'string' && /^\d{6}$/.test(otp);
}

// Serialize validation, failed-attempt accounting and the shared link/code claim.
// A failed transaction can be retried without spending a valid credential.
async function redeemEmailChallenge(db, credential) {
  const byLink = credential.token !== undefined;
  const lookup = byLink ? 'eat.token_hash' : 'eat.challenge_id';
  const value = byLink ? hashLink(credential.token) : credential.challengeId;
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [[row]] = await conn.execute(
      `SELECT eat.id AS challengeRowId, eat.otp_digest, u.id, u.session_version,
              u.email, u.name, u.role, u.account_type, u.github_username, u.intranet_username,
              u.avatar_url, u.company_email, u.bio, u.department, u.position, u.company,
              u.telephone, u.calendar_link, u.created_at, u.last_login, u.company_email_created_at,
              u.company_email_last_reset, u.email_provider
       FROM email_auth_tokens eat
       JOIN users u ON u.id = eat.user_id AND u.session_version = eat.session_version
       WHERE ${lookup} = ? AND eat.used_at IS NULL AND eat.expires_at > NOW() AND eat.attempts_remaining > 0
       FOR UPDATE`, [value]
    );
    if (!canSignIn(row)) {
      await conn.rollback();
      return null;
    }

    if (!byLink) {
      const candidate = digestOtp(credential.challengeId, row.id, row.session_version, credential.otp);
      if (!row.otp_digest || !timingSafeEqual(row.otp_digest, candidate)) {
        await conn.execute(
          'UPDATE email_auth_tokens SET attempts_remaining = attempts_remaining - 1 WHERE id = ? AND attempts_remaining > 0',
          [row.challengeRowId]
        );
        await conn.commit();
        return null;
      }
    }
    const [claimed] = await conn.execute(
      'UPDATE email_auth_tokens SET used_at = NOW() WHERE id = ? AND used_at IS NULL AND expires_at > NOW() AND attempts_remaining > 0',
      [row.challengeRowId]
    );
    if (!claimed.affectedRows) {
      await conn.rollback();
      return null;
    }
    await conn.execute('UPDATE users SET last_login = NOW() WHERE id = ?', [row.id]);
    await conn.commit();
    return row;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

module.exports = { createEmailChallenge, validEmailCredential, redeemEmailChallenge, lifetimeMinutes };
