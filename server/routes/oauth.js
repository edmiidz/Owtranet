/**
 * OAuth endpoints for "Connect to your AI" (docs/CONNECT_YOUR_AI.md).
 *
 * Discovery (mounted at the site root, ahead of the SPA catch-all):
 *   GET  /.well-known/oauth-authorization-server            RFC 8414
 *   GET  /.well-known/oauth-protected-resource[/api/mcp]    RFC 9728
 *
 * Under /api/oauth:
 *   POST   /register             RFC 7591 dynamic client registration (public)
 *   POST   /token                authorization_code + refresh_token grants (public)
 *   POST   /revoke               RFC 7009 (public)
 *   GET    /authorize/details    consent page: who is asking, where it goes back to (member JWT)
 *   POST   /authorize            consent page: Allow / Cancel → { redirect_to } (member JWT)
 *   GET    /connections          Profile → Connect to your AI: connected assistants (member JWT)
 *   DELETE /connections/:id      disconnect one (member JWT)
 *
 * The browser part of /oauth/authorize is a client page (OAuthAuthorizePage),
 * so sign-in and the session are exactly the web app's.
 */
const express = require('express');
const oauth = require('../lib/oauthConnector');

const KNOWN_SCOPES = new Set([...oauth.RESOURCE_SCOPES, 'offline_access']);

// Dynamic registration is unauthenticated, so cap it per IP.
const REGISTER_LIMIT_PER_HOUR = Number(process.env.OAUTH_REGISTER_LIMIT_PER_HOUR) || 30;
const registerHits = new Map();
function registerAllowed(ip) {
  const now = Date.now();
  const recent = (registerHits.get(ip) || []).filter(t => now - t < 3600 * 1000);
  if (recent.length >= REGISTER_LIMIT_PER_HOUR) {
    registerHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  registerHits.set(ip, recent);
  return true;
}

// The default article (content/articles/connect-your-ai.md) explains it to members.
function docsUrl() {
  return `${oauth.issuer()}/forum/post/connect-your-ai`;
}

function authorizationServerMetadata() {
  const iss = oauth.issuer();
  return {
    issuer: iss,
    authorization_endpoint: `${iss}/oauth/authorize`,
    token_endpoint: `${iss}/api/oauth/token`,
    registration_endpoint: `${iss}/api/oauth/register`,
    revocation_endpoint: `${iss}/api/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...oauth.RESOURCE_SCOPES, 'offline_access'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: docsUrl()
  };
}

function protectedResourceMetadata(resourceName) {
  return {
    resource: oauth.mcpResourceUrl(),
    authorization_servers: [oauth.issuer()],
    scopes_supported: oauth.RESOURCE_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: resourceName,
    resource_documentation: docsUrl()
  };
}

function wellKnownRouter({ siteName = 'Owtranet' } = {}) {
  const router = express.Router();
  const json = body => (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.set('Access-Control-Allow-Origin', '*');
    res.json(body());
  };
  router.get('/.well-known/oauth-authorization-server', json(authorizationServerMetadata));
  router.get('/.well-known/oauth-authorization-server/*', json(authorizationServerMetadata));
  router.get('/.well-known/oauth-protected-resource', json(() => protectedResourceMetadata(siteName)));
  router.get('/.well-known/oauth-protected-resource/api/mcp', json(() => protectedResourceMetadata(siteName)));
  return router;
}

function clientIp(req) {
  return String(req.ip || '').slice(0, 45) || null;
}

function oauthError(res, status, error, description) {
  res.set('Cache-Control', 'no-store');
  return res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
}

function redirectWith(redirectUri, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, v);
  }
  return u.toString();
}

/**
 * Check an authorization request. Errors about the client or redirect_uri are
 * shown on the page (never redirected: RFC 6749 section 4.1.2, error responses). Everything else
 * goes back to the assistant as ?error=...
 */
async function validateAuthorizeRequest(store, q) {
  const client = await store.getClient(q.client_id);
  if (!client) return { fatal: 'This connection request is from an unknown app. Start again from your AI assistant.' };
  if (!q.redirect_uri || !oauth.redirectUriMatches(String(q.redirect_uri), client.redirect_uris)) {
    return { fatal: 'This connection request has an invalid return address. Start again from your AI assistant.' };
  }
  const back = error => ({
    redirect: redirectWith(q.redirect_uri, { error, state: q.state, iss: oauth.issuer() })
  });
  if (q.response_type !== 'code') return back('unsupported_response_type');
  if (!q.code_challenge || q.code_challenge_method !== 'S256') return back('invalid_request');
  if (q.resource) {
    // RFC 8707. /api/mcp is our only resource, so the bare origin names it too
    // (some clients send that), and a repeated parameter is fine if every copy
    // names it. Anything else is a token meant for somewhere else.
    const ok = new Set([oauth.mcpResourceUrl(), oauth.issuer()].map(v => v.replace(/\/+$/, '')));
    const sent = (Array.isArray(q.resource) ? q.resource : [q.resource]).map(v => String(v).replace(/\/+$/, ''));
    if (!sent.every(v => ok.has(v))) return back('invalid_target');
  }
  const requested = String(q.scope || '').split(/\s+/).filter(Boolean);
  if (requested.some(s => !KNOWN_SCOPES.has(s))) return back('invalid_scope');
  return { client };
}

/**
 * @param {object} opts
 * @param {(userId: number) => Promise<string|null>} [opts.mailboxFor]
 *   The member's self-hosted mailbox address, or null when they have none. The
 *   consent page offers email access only to members with one.
 */
module.exports = function createOAuthRoutes({ store, getDb, authenticateToken, mailboxFor = async () => null }) {
  const router = express.Router();

  // ---- RFC 7591 dynamic client registration
  router.post('/register', async (req, res) => {
    try {
      const ip = clientIp(req);
      if (!registerAllowed(ip)) return oauthError(res, 429, 'invalid_request', 'Too many registrations, try again later');
      const body = req.body || {};
      const redirectUris = body.redirect_uris;
      if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > 10) {
        return oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be a non-empty array');
      }
      const bad = redirectUris.find(u => typeof u !== 'string' || !oauth.isAllowedRedirectUri(u));
      if (bad !== undefined) {
        return oauthError(res, 400, 'invalid_redirect_uri',
          'Only known AI assistants can connect: redirect_uris must be Claude\'s callback ' +
          '(https://claude.ai/api/mcp/auth_callback), a loopback address, a ChatGPT connector callback ' +
          '(https://chatgpt.com/connector/oauth/{id}), or one the operator added to OAUTH_EXTRA_REDIRECT_URIS');
      }
      if (body.grant_types && !body.grant_types.every(g => ['authorization_code', 'refresh_token'].includes(g))) {
        return oauthError(res, 400, 'invalid_client_metadata', 'Unsupported grant_types');
      }
      const client = await store.registerClient(body, ip);
      res.set('Cache-Control', 'no-store');
      return res.status(201).json({
        client_id: client.client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.client_name,
        redirect_uris: redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: oauth.RESOURCE_SCOPES.join(' ')
      });
    } catch (e) {
      console.error('[AI connector] register failed:', e);
      return oauthError(res, 500, 'server_error');
    }
  });

  // ---- Token endpoint (form-urlencoded per RFC 6749; JSON also accepted)
  router.post('/token', async (req, res) => {
    try {
      const body = req.body || {};
      let clientId = body.client_id;
      // Tolerate client_secret_basic-style headers carrying the client_id.
      const basic = /^Basic\s+(.+)$/i.exec(req.get('authorization') || '');
      if (!clientId && basic) {
        clientId = decodeURIComponent(Buffer.from(basic[1], 'base64').toString().split(':')[0] || '');
      }
      let result;
      if (body.grant_type === 'authorization_code') {
        result = await store.exchangeCode({
          code: body.code, clientId, redirectUri: body.redirect_uri, codeVerifier: body.code_verifier, ip: clientIp(req)
        });
      } else if (body.grant_type === 'refresh_token') {
        result = await store.refreshGrant({ refreshToken: body.refresh_token, clientId, ip: clientIp(req) });
      } else {
        return oauthError(res, 400, 'unsupported_grant_type');
      }
      if (result.error) return oauthError(res, 400, result.error, result.description);
      res.set('Cache-Control', 'no-store');
      res.set('Pragma', 'no-cache');
      return res.json(result.tokens);
    } catch (e) {
      console.error('[AI connector] token failed:', e);
      return oauthError(res, 500, 'server_error');
    }
  });

  // ---- RFC 7009 revocation: always 200
  router.post('/revoke', async (req, res) => {
    try {
      await store.revokeToken((req.body || {}).token);
    } catch (e) {
      console.error('[AI connector] revoke failed:', e.message);
    }
    res.set('Cache-Control', 'no-store');
    return res.status(200).json({});
  });

  // ---- Consent page support (signed-in member)
  async function activeUser(userId) {
    const [rows] = await getDb().query('SELECT id, name, email, role FROM users WHERE id = ? LIMIT 1', [userId]);
    return rows[0] && oauth.isActiveRole(rows[0].role) ? rows[0] : null;
  }

  router.get('/authorize/details', authenticateToken, async (req, res) => {
    try {
      const user = await activeUser(req.user.userId);
      if (!user) return res.status(403).json({ error: 'Your account cannot connect an AI assistant yet' });
      const v = await validateAuthorizeRequest(store, req.query);
      if (v.fatal) return res.status(400).json({ error: v.fatal });
      if (v.redirect) return res.json({ redirect_to: v.redirect });
      const redirectUri = String(req.query.redirect_uri);
      // Name the assistant from where the code goes back to, not from client_name.
      const assistant = oauth.assistantLabel(redirectUri) || 'AI assistant';
      return res.json({
        assistant,
        redirect_host: new URL(redirectUri).host,
        is_loopback: oauth.isLoopback(redirectUri),
        user: { name: user.name, email: user.email },
        mailbox: await mailboxFor(user.id)
      });
    } catch (e) {
      console.error('[AI connector] authorize details failed:', e);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  });

  router.post('/authorize', authenticateToken, async (req, res) => {
    try {
      const q = req.body || {};
      const user = await activeUser(req.user.userId);
      if (!user) return res.status(403).json({ error: 'Your account cannot connect an AI assistant yet' });
      const v = await validateAuthorizeRequest(store, q);
      if (v.fatal) return res.status(400).json({ error: v.fatal });
      if (v.redirect) return res.json({ redirect_to: v.redirect });

      if (q.decision !== 'allow') {
        return res.json({ redirect_to: redirectWith(q.redirect_uri, { error: 'access_denied', state: q.state, iss: oauth.issuer() }) });
      }
      // read always; write and mail only when the member ticked them. Mail also
      // needs a self-hosted mailbox, checked again here, not only on the page.
      const ticked = v => v === true || v === 'true';
      const scopes = [oauth.SCOPE_READ];
      if (ticked(q.allow_write)) scopes.push(oauth.SCOPE_WRITE);
      if (ticked(q.allow_mail) && await mailboxFor(user.id)) scopes.push(oauth.SCOPE_MAIL);
      const grantedScope = scopes.join(' ');
      const code = await store.createAuthorizationCode({
        clientId: v.client.client_id,
        userId: user.id,
        redirectUri: String(q.redirect_uri),
        codeChallenge: String(q.code_challenge),
        scope: grantedScope,
        resource: q.resource ? oauth.mcpResourceUrl() : null // validated above: it names /api/mcp
      });
      return res.json({ redirect_to: redirectWith(q.redirect_uri, { code, state: q.state, iss: oauth.issuer() }) });
    } catch (e) {
      console.error('[AI connector] authorize failed:', e);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }
  });

  // ---- Profile → Connect to your AI: list and disconnect
  router.get('/connections', authenticateToken, async (req, res) => {
    try {
      const connections = await store.listConnections(req.user.userId);
      return res.json({ connector_url: oauth.mcpResourceUrl(), connections });
    } catch (e) {
      console.error('[AI connector] list connections failed:', e);
      return res.status(500).json({ error: 'Could not load your AI assistant connections' });
    }
  });

  router.delete('/connections/:id', authenticateToken, async (req, res) => {
    try {
      const ok = await store.disconnect(req.user.userId, parseInt(req.params.id, 10));
      if (!ok) return res.status(404).json({ error: 'Connection not found' });
      return res.json({ success: true });
    } catch (e) {
      console.error('[AI connector] disconnect failed:', e);
      return res.status(500).json({ error: 'Could not disconnect' });
    }
  });

  return router;
};

module.exports.wellKnownRouter = wellKnownRouter;
module.exports.authorizationServerMetadata = authorizationServerMetadata;
module.exports.protectedResourceMetadata = protectedResourceMetadata;
