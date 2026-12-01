const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');

const issuer = 'owtranet';
const sessionAudience = 'owtranet-workspace';
const crmAudience = 'owtranet-crm';
const activeRoles = ['user', 'moderator', 'admin'];

function isActiveMember(user) {
  return user?.account_type === 'human' && activeRoles.includes(user.role);
}

function canSignIn(user) {
  return isActiveMember(user) || (user?.account_type === 'human' && user.role === 'pending_agreement');
}

function signSession(user, expiresIn = '7d') {
  if (!Number.isInteger(user.session_version)) throw new Error('Missing session version');
  return jwt.sign({
    userId: user.id,
    sv: user.session_version,
    // Older clients use these display fields when composing mail. The API loads
    // authorization and profile fields from the database on every request.
    email: user.email,
    github_username: user.github_username,
  }, process.env.JWT_SECRET, { algorithm: 'HS256', issuer, audience: sessionAudience, jwtid: randomUUID(), expiresIn });
}

function verifyToken(token, key, audience) {
  try {
    const claims = jwt.verify(token, key, { algorithms: ['HS256'], issuer, audience });
    return Number.isSafeInteger(claims.userId) && claims.userId > 0 &&
      Number.isInteger(claims.sv) && Number.isInteger(claims.exp) ? claims : null;
  } catch {
    return null;
  }
}

function verifySession(token) {
  return verifyToken(token, process.env.JWT_SECRET, sessionAudience);
}

function crmConfig() {
  const key = process.env.CRM_JWT_SECRET;
  if (!key || key.length < 32 || key === process.env.JWT_SECRET) return null;
  try {
    const url = new URL(process.env.CRM_CALLBACK_URL);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null;
    return { key, callback: url.href };
  } catch {
    return null;
  }
}

function signCrmIdentity(user, session, key) {
  return jwt.sign({
    userId: user.userId,
    email: user.email,
    sv: session.sv,
    scope: 'identity',
    exp: Math.min(session.exp, Math.floor(Date.now() / 1000) + 300),
  }, key, { algorithm: 'HS256', issuer, audience: crmAudience });
}

function verifyCrmIdentity(token, key) {
  const claims = verifyToken(token, key, crmAudience);
  return claims?.scope === 'identity' ? claims : null;
}

async function loadAccount(db, id) {
  const [[user]] = await db.execute(
    `SELECT id, name, email, role, account_type, session_version, hourly_rate,
            github_username, intranet_username FROM users WHERE id = ?`, [id]
  );
  return user;
}

async function resolveSessionAccount(db, session) {
  if (!session) return null;
  const user = await loadAccount(db, session.userId);
  return canSignIn(user) && session.sv === user.session_version ? user : null;
}

module.exports = { resolveSessionAccount, canSignIn, isActiveMember, signSession, verifySession, crmConfig, signCrmIdentity, verifyCrmIdentity, loadAccount };
