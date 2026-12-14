/**
 * OAuth 2.1 authorization server for "Connect to your AI": the MCP connector
 * that lets Claude, ChatGPT and Claude Code use this community on a member's
 * behalf. Both assistants connect to the same /api/mcp (server/routes/mcp.js).
 * Write-up: docs/CONNECT_YOUR_AI.md.
 *
 * Just enough OAuth for an assistant to connect on a member's behalf:
 *   - Dynamic Client Registration (RFC 7591). Every client is public and uses PKCE (S256).
 *   - Redirect URIs are limited to known assistants: Claude's hosted callbacks,
 *     loopback on any port (Claude Code and other local clients, RFC 8252),
 *     ChatGPT's connector callbacks, and any exact URIs the operator lists in
 *     OAUTH_EXTRA_REDIRECT_URIS. Nothing else can register, so a third party
 *     cannot use this server to collect members' tokens.
 *   - Which assistant a connection belongs to is read from its redirect URI host
 *     (assistantLabel), never from the self-declared client_name.
 *   - Opaque tokens. Only their SHA-256 hashes are stored. They are high-entropy
 *     random values, so a fast hash is enough (unlike passwords).
 *   - One oauth_grants row per connection, holding the current access/refresh
 *     pair. A refresh rotates both. Revoking the row disconnects that assistant.
 *
 * Access tokens also work on the public API (/api/v1), which is how the MCP
 * tools reach the community: authenticateApiToken in server.js accepts them.
 */
const crypto = require('crypto');

// read  — read what the member can see (always granted).
// write — create posts, comments, tasks and messages as the member. Only when
//         the member ticks it on the consent page.
// mail  — read the member's own self-hosted mailbox and save drafts in it
//         (never send). Only when the member ticks it, separately from write:
//         email is written by outsiders, so it is the connector's riskiest input.
const SCOPE_READ = 'read';
const SCOPE_WRITE = 'write';
const SCOPE_MAIL = 'mail';
const RESOURCE_SCOPES = [SCOPE_READ, SCOPE_WRITE, SCOPE_MAIL];

const ACCESS_TOKEN_TTL_SECS = 60 * 60;            // 1 hour
const REFRESH_TOKEN_TTL_SECS = 90 * 24 * 60 * 60; // 90 days, renewed on every refresh
const CODE_TTL_SECS = 5 * 60;

const ACCESS_PREFIX = 'owt_at_';
const REFRESH_PREFIX = 'owt_rt_';

// Roles that may hold a connection. pending_agreement members sign first.
const ACTIVE_ROLES = new Set(['user', 'admin', 'moderator']);

const HOSTED_CALLBACKS = new Set([
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback'
]);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// ChatGPT. The older fixed callback is an exact match. The current one carries
// a per-connector id (https://chatgpt.com/connector/oauth/{callback_id}); that
// looser shape is accepted only at registration. After that,
// redirectUriMatches() requires the exact URI the client registered.
const CHATGPT_HOST = 'chatgpt.com';
const CHATGPT_EXACT_CALLBACKS = new Set(['https://chatgpt.com/connector_platform_oauth_redirect']);
const CHATGPT_CALLBACK_PATH = /^\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;

const ASSISTANT_CLAUDE = 'Claude';
const ASSISTANT_CHATGPT = 'ChatGPT';
const ASSISTANT_LOCAL = 'Claude Code or another local app';
const ASSISTANT_OTHER = 'AI assistant';

function issuer() {
  return (process.env.OAUTH_ISSUER || process.env.BASE_URL || 'http://localhost:3006').replace(/\/+$/, '');
}
function mcpResourceUrl() {
  return `${issuer()}/api/mcp`;
}
function resourceMetadataUrl() {
  return `${issuer()}/.well-known/oauth-protected-resource/api/mcp`;
}

function hasScope(granted, scope) {
  return String(granted || '').split(/\s+/).includes(scope);
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}
function utcSql(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}
function secondsFromNow(secs) {
  return utcSql(new Date(Date.now() + secs * 1000));
}

function parseUrl(value) {
  try { return new URL(String(value)); } catch { return null; }
}
function isLoopbackUrl(u) {
  return !!u && u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname);
}

function extraRedirectUris() {
  return new Set(String(process.env.OAUTH_EXTRA_REDIRECT_URIS || '')
    .split(',').map(s => s.trim()).filter(s => /^https:\/\//.test(s)));
}

function isChatGptCallback(value) {
  const raw = String(value);
  if (CHATGPT_EXACT_CALLBACKS.has(raw)) return true;
  const u = parseUrl(raw);
  if (!u || u.protocol !== 'https:' || u.hostname !== CHATGPT_HOST || u.port) return false;
  if (u.username || u.password || u.search || u.hash) return false;
  // The URL parser resolves "..", so also check the raw string to refuse
  // anything that is not already in its plain form.
  return CHATGPT_CALLBACK_PATH.test(u.pathname) && raw === `https://${CHATGPT_HOST}${u.pathname}`;
}

/** May a client register this redirect URI? */
function isAllowedRedirectUri(value) {
  const raw = String(value);
  if (HOSTED_CALLBACKS.has(raw)) return true;
  if (isChatGptCallback(raw)) return true;
  if (extraRedirectUris().has(raw)) return true;
  const u = parseUrl(raw);
  return isLoopbackUrl(u) && !u.hash && !u.username && !u.password;
}

/**
 * Which assistant a redirect URI belongs to, for what we show members. Taken
 * from the URI, because client_name is whatever the registering client claims.
 * Returns null for a URI that could not have registered.
 */
function assistantLabel(redirectUri) {
  const raw = String(redirectUri || '');
  if (HOSTED_CALLBACKS.has(raw)) return ASSISTANT_CLAUDE;
  if (isChatGptCallback(raw)) return ASSISTANT_CHATGPT;
  if (isLoopbackUrl(parseUrl(raw))) return ASSISTANT_LOCAL;
  if (extraRedirectUris().has(raw)) return ASSISTANT_OTHER;
  return null;
}

/** The assistant behind a registered client, from its redirect URIs. */
function assistantForClient(redirectUris) {
  for (const uri of parseJsonArray(redirectUris)) {
    const label = assistantLabel(uri);
    if (label) return label;
  }
  return ASSISTANT_OTHER;
}

/**
 * Does the redirect_uri on an authorization request match one the client
 * registered? Exact match, except that loopback URIs ignore the port, as RFC 8252
 * section 7.3 requires (Claude Code picks a new port each session).
 */
function redirectUriMatches(requested, registered) {
  if (!Array.isArray(registered)) return false;
  if (registered.includes(requested)) return true;
  const r = parseUrl(requested);
  if (!isLoopbackUrl(r)) return false;
  return registered.some(reg => {
    const g = parseUrl(reg);
    return isLoopbackUrl(g) && g.hostname === r.hostname && g.pathname === r.pathname && g.search === r.search;
  });
}

/** Verify a PKCE S256 code_verifier against the stored challenge. */
function pkceMatches(verifier, challenge) {
  if (!verifier || !challenge) return false;
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(computed);
  const b = Buffer.from(String(challenge));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isActiveRole(role) {
  return ACTIVE_ROLES.has(role);
}

function newTokenPair() {
  return {
    accessToken: ACCESS_PREFIX + randomToken(32),
    refreshToken: REFRESH_PREFIX + randomToken(32)
  };
}

function tokenResponse({ accessToken, refreshToken }, scope) {
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECS,
    refresh_token: refreshToken,
    scope
  };
}

/**
 * The database half. `audit` is the server's audit trail (server/lib/audit.js);
 * connecting and disconnecting an assistant are recorded there.
 */
function createOAuthStore({ getDb, audit = null }) {
  async function record(userId, grantId, action, changes, reason) {
    if (!audit) return;
    await audit.change(null, {
      action, entityType: 'oauth_grant', entityId: grantId, changes, reason,
      actor: { userId, type: 'user' }
    });
  }

  // ------------------------------------------------------------ clients

  async function registerClient({ client_name, redirect_uris, client_uri }, ip) {
    const clientId = `owt_${randomToken(18)}`;
    const name = String(client_name || 'AI assistant').slice(0, 200);
    await getDb().query(
      `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, client_uri, created_ip)
       VALUES (?, ?, ?, ?, ?)`,
      [clientId, name, JSON.stringify(redirect_uris), client_uri ? String(client_uri).slice(0, 500) : null, ip || null]
    );
    return { client_id: clientId, client_name: name };
  }

  async function getClient(clientId) {
    if (!clientId) return null;
    const [rows] = await getDb().query(
      'SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ? LIMIT 1',
      [String(clientId)]
    );
    if (!rows.length) return null;
    return { ...rows[0], redirect_uris: parseJsonArray(rows[0].redirect_uris) };
  }

  // ------------------------------------------------------------ codes

  async function createAuthorizationCode({ clientId, userId, redirectUri, codeChallenge, scope, resource }) {
    const code = randomToken(32);
    await getDb().query(
      `INSERT INTO oauth_authorization_codes
         (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [sha256(code), clientId, userId, redirectUri, codeChallenge, scope, resource || null, secondsFromNow(CODE_TTL_SECS)]
    );
    return code;
  }

  /**
   * Trade an authorization code for a grant. Returns { tokens } or { error }.
   * A code works once. If it is presented again, the grant it produced is
   * revoked, because a reused code means someone else may hold it.
   */
  async function exchangeCode({ code, clientId, redirectUri, codeVerifier, ip }) {
    if (!code || !clientId || !redirectUri || !codeVerifier) {
      return { error: 'invalid_request', description: 'code, client_id, redirect_uri and code_verifier are required' };
    }
    const db = getDb();
    const codeHash = sha256(code);
    const [rows] = await db.query(
      `SELECT code_hash, client_id, user_id, redirect_uri, code_challenge, scope, used_at, grant_id,
              expires_at < UTC_TIMESTAMP() AS expired
       FROM oauth_authorization_codes WHERE code_hash = ? LIMIT 1`,
      [codeHash]
    );
    const row = rows[0];
    if (!row) return { error: 'invalid_grant', description: 'Unknown authorization code' };
    if (row.used_at) {
      if (row.grant_id) await revokeGrant(row.grant_id, 'authorization code reused');
      return { error: 'invalid_grant', description: 'Authorization code already used' };
    }
    if (Number(row.expired)) return { error: 'invalid_grant', description: 'Authorization code expired' };
    if (row.client_id !== String(clientId)) return { error: 'invalid_grant', description: 'Code was issued to another client' };
    if (row.redirect_uri !== String(redirectUri)) return { error: 'invalid_grant', description: 'redirect_uri does not match' };
    if (!pkceMatches(String(codeVerifier), row.code_challenge)) return { error: 'invalid_grant', description: 'PKCE verification failed' };

    // Claim the code atomically so two concurrent exchanges cannot both succeed.
    const [claim] = await db.query(
      'UPDATE oauth_authorization_codes SET used_at = UTC_TIMESTAMP() WHERE code_hash = ? AND used_at IS NULL',
      [codeHash]
    );
    if (!claim.affectedRows) return { error: 'invalid_grant', description: 'Authorization code already used' };

    const [userRows] = await db.query('SELECT id, role FROM users WHERE id = ? LIMIT 1', [row.user_id]);
    if (!userRows.length || !isActiveRole(userRows[0].role)) {
      return { error: 'invalid_grant', description: 'This account is no longer active' };
    }

    const client = await getClient(row.client_id);
    const tokens = newTokenPair();
    const [ins] = await db.query(
      `INSERT INTO oauth_grants
         (user_id, client_id, client_name, scope, access_token_hash, access_expires_at,
          refresh_token_hash, refresh_expires_at, last_used_at, last_used_ip, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), ?, UTC_TIMESTAMP())`,
      [row.user_id, row.client_id, client ? client.client_name : null, row.scope,
       sha256(tokens.accessToken), secondsFromNow(ACCESS_TOKEN_TTL_SECS),
       sha256(tokens.refreshToken), secondsFromNow(REFRESH_TOKEN_TTL_SECS), ip || null]
    );
    await db.query('UPDATE oauth_authorization_codes SET grant_id = ? WHERE code_hash = ?', [ins.insertId, codeHash]);
    const assistant = assistantLabel(row.redirect_uri) || ASSISTANT_OTHER;
    await record(row.user_id, ins.insertId, 'ai_connector.connect',
      { assistant: { old: null, new: assistant }, scope: { old: null, new: row.scope } },
      `Connected ${assistant} (${client ? client.client_name : row.client_id})`);

    return { tokens: tokenResponse(tokens, row.scope) };
  }

  // ------------------------------------------------------------ tokens

  /** Rotate a grant's tokens. The old refresh token stops working immediately. */
  async function refreshGrant({ refreshToken, clientId, ip }) {
    if (!refreshToken) return { error: 'invalid_request', description: 'refresh_token is required' };
    const db = getDb();
    const [rows] = await db.query(
      `SELECT g.id, g.client_id, g.scope, g.user_id, u.role,
              (g.refresh_expires_at < UTC_TIMESTAMP()) AS expired
       FROM oauth_grants g JOIN users u ON u.id = g.user_id
       WHERE g.refresh_token_hash = ? AND g.revoked_at IS NULL LIMIT 1`,
      [sha256(refreshToken)]
    );
    const grant = rows[0];
    if (!grant || Number(grant.expired)) return { error: 'invalid_grant', description: 'Refresh token is invalid or expired' };
    if (clientId && String(clientId) !== grant.client_id) return { error: 'invalid_grant', description: 'Refresh token was issued to another client' };
    if (!isActiveRole(grant.role)) return { error: 'invalid_grant', description: 'This account is no longer active' };

    const tokens = newTokenPair();
    const [upd] = await db.query(
      `UPDATE oauth_grants
          SET access_token_hash = ?, access_expires_at = ?, refresh_token_hash = ?, refresh_expires_at = ?,
              last_used_at = UTC_TIMESTAMP(), last_used_ip = ?
        WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL`,
      [sha256(tokens.accessToken), secondsFromNow(ACCESS_TOKEN_TTL_SECS),
       sha256(tokens.refreshToken), secondsFromNow(REFRESH_TOKEN_TTL_SECS), ip || null,
       grant.id, sha256(refreshToken)]
    );
    // Lost a race with a concurrent refresh of the same token.
    if (!upd.affectedRows) return { error: 'invalid_grant', description: 'Refresh token already used' };
    return { tokens: tokenResponse(tokens, grant.scope) };
  }

  /**
   * Resolve a bearer access token to its member. Returns null when the token is
   * unknown, expired, revoked, or the account is no longer active. The row has
   * the users columns (`*`) plus grant_id, scope and assistant.
   */
  async function authenticateAccessToken(accessToken, ip) {
    if (!accessToken || !String(accessToken).startsWith(ACCESS_PREFIX)) return null;
    const db = getDb();
    const [rows] = await db.query(
      `SELECT u.*, g.id AS grant_id, g.scope AS grant_scope, c.redirect_uris AS grant_redirect_uris
       FROM oauth_grants g JOIN users u ON u.id = g.user_id
       LEFT JOIN oauth_clients c ON c.client_id = g.client_id
       WHERE g.access_token_hash = ? AND g.revoked_at IS NULL AND g.access_expires_at > UTC_TIMESTAMP()
       LIMIT 1`,
      [sha256(accessToken)]
    );
    const found = rows[0];
    if (!found || !isActiveRole(found.role)) return null;
    const { grant_redirect_uris: redirectUris, grant_id: grantId, grant_scope: scope, ...user } = found;
    // Best effort: "last used" for the connections list.
    db.query('UPDATE oauth_grants SET last_used_at = UTC_TIMESTAMP(), last_used_ip = ? WHERE id = ?', [ip || null, grantId])
      .catch(() => {});
    return { user, grantId, scope, assistant: assistantForClient(redirectUris) };
  }

  /** RFC 7009 revocation: accepts either token of a grant, revokes the whole grant. */
  async function revokeToken(token) {
    if (!token) return;
    const hash = sha256(token);
    const [rows] = await getDb().query(
      `SELECT id, user_id FROM oauth_grants
       WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL LIMIT 1`,
      [hash, hash]
    );
    if (rows.length) await revokeGrant(rows[0].id, 'revoked by the assistant', rows[0].user_id);
  }

  async function revokeGrant(grantId, reason, userId = null) {
    const db = getDb();
    const [res] = await db.query(
      `UPDATE oauth_grants
          SET revoked_at = UTC_TIMESTAMP(), revoked_reason = ?, access_token_hash = NULL, refresh_token_hash = NULL
        WHERE id = ? AND revoked_at IS NULL`,
      [String(reason).slice(0, 100), grantId]
    );
    if (res.affectedRows) {
      let owner = userId;
      if (!owner) {
        const [r] = await db.query('SELECT user_id FROM oauth_grants WHERE id = ?', [grantId]);
        owner = r[0] ? r[0].user_id : null;
      }
      if (owner) {
        await record(owner, grantId, 'ai_connector.disconnect',
          { revoked: { old: false, new: true } }, `AI assistant disconnected: ${reason}`);
      }
    }
    return res.affectedRows > 0;
  }

  // ------------------------------------------------------------ connections (profile page)

  async function listConnections(userId) {
    const [rows] = await getDb().query(
      `SELECT g.id, g.client_name, g.scope, g.created_at, g.last_used_at, c.redirect_uris
       FROM oauth_grants g LEFT JOIN oauth_clients c ON c.client_id = g.client_id
       WHERE g.user_id = ? AND g.revoked_at IS NULL AND g.refresh_expires_at > UTC_TIMESTAMP()
       ORDER BY g.created_at DESC`,
      [userId]
    );
    return rows.map(({ redirect_uris: redirectUris, ...r }) => ({
      ...r,
      can_write: hasScope(r.scope, SCOPE_WRITE),
      can_read_mail: hasScope(r.scope, SCOPE_MAIL),
      assistant: assistantForClient(redirectUris)
    }));
  }

  async function disconnect(userId, grantId) {
    const [rows] = await getDb().query(
      'SELECT id FROM oauth_grants WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
      [grantId, userId]
    );
    if (!rows.length) return false;
    return revokeGrant(grantId, 'disconnected by the member', userId);
  }

  return {
    registerClient,
    getClient,
    createAuthorizationCode,
    exchangeCode,
    refreshGrant,
    authenticateAccessToken,
    revokeToken,
    revokeGrant,
    listConnections,
    disconnect
  };
}

module.exports = {
  SCOPE_READ,
  SCOPE_WRITE,
  SCOPE_MAIL,
  RESOURCE_SCOPES,
  ACCESS_PREFIX,
  ACCESS_TOKEN_TTL_SECS,
  ASSISTANT_CLAUDE,
  ASSISTANT_CHATGPT,
  ASSISTANT_LOCAL,
  hasScope,
  isActiveRole,
  issuer,
  mcpResourceUrl,
  resourceMetadataUrl,
  isAllowedRedirectUri,
  assistantLabel,
  assistantForClient,
  redirectUriMatches,
  pkceMatches,
  isLoopback: value => isLoopbackUrl(parseUrl(value)),
  sha256,
  createOAuthStore
};
