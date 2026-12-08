// Unit tests for server/lib/oauthConnector.js (Connect to your AI). Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const oauth = require('../server/lib/oauthConnector');

test('only known assistants can register a redirect URI', () => {
  assert.ok(oauth.isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback'));
  assert.ok(oauth.isAllowedRedirectUri('https://claude.com/api/mcp/auth_callback'));
  assert.ok(oauth.isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect'));
  assert.ok(oauth.isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc_123-XYZ'));
  assert.ok(oauth.isAllowedRedirectUri('http://localhost:53412/callback'));
  assert.ok(oauth.isAllowedRedirectUri('http://127.0.0.1:6274/oauth/callback'));

  assert.ok(!oauth.isAllowedRedirectUri('https://evil.example.com/callback'));
  assert.ok(!oauth.isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback?x=1'));
  assert.ok(!oauth.isAllowedRedirectUri('https://chatgpt.com/connector/oauth/../../evil'));
  assert.ok(!oauth.isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc?next=evil'));
  assert.ok(!oauth.isAllowedRedirectUri('https://localhost/callback'), 'loopback must be http');
  assert.ok(!oauth.isAllowedRedirectUri('http://user:pw@localhost:1/cb'));
});

test('OAUTH_EXTRA_REDIRECT_URIS adds exact https callbacks only', () => {
  process.env.OAUTH_EXTRA_REDIRECT_URIS = 'https://assistant.example.com/cb, http://insecure.example.com/cb';
  try {
    assert.ok(oauth.isAllowedRedirectUri('https://assistant.example.com/cb'));
    assert.ok(!oauth.isAllowedRedirectUri('https://assistant.example.com/cb2'));
    assert.ok(!oauth.isAllowedRedirectUri('http://insecure.example.com/cb'));
    assert.equal(oauth.assistantLabel('https://assistant.example.com/cb'), 'AI assistant');
  } finally {
    delete process.env.OAUTH_EXTRA_REDIRECT_URIS;
  }
});

test('the assistant is named from the redirect URI, not the client name', () => {
  assert.equal(oauth.assistantLabel('https://claude.ai/api/mcp/auth_callback'), 'Claude');
  assert.equal(oauth.assistantLabel('https://chatgpt.com/connector/oauth/x1'), 'ChatGPT');
  assert.match(oauth.assistantLabel('http://localhost:9999/cb'), /Claude Code/);
  assert.equal(oauth.assistantLabel('https://evil.example.com/'), null);
  assert.equal(oauth.assistantForClient(JSON.stringify(['https://claude.ai/api/mcp/auth_callback'])), 'Claude');
});

test('loopback redirect URIs match on any port; everything else exactly', () => {
  const registered = ['http://localhost:1111/callback', 'https://claude.ai/api/mcp/auth_callback'];
  assert.ok(oauth.redirectUriMatches('http://localhost:2222/callback', registered));
  assert.ok(!oauth.redirectUriMatches('http://localhost:2222/other', registered));
  assert.ok(!oauth.redirectUriMatches('http://127.0.0.1:1111/callback', registered), 'host must match');
  assert.ok(oauth.redirectUriMatches('https://claude.ai/api/mcp/auth_callback', registered));
  assert.ok(!oauth.redirectUriMatches('https://claude.com/api/mcp/auth_callback', registered));
});

test('PKCE S256', () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.ok(oauth.pkceMatches(verifier, challenge));
  assert.ok(!oauth.pkceMatches(verifier + 'x', challenge));
  assert.ok(!oauth.pkceMatches('short', challenge));
  assert.ok(!oauth.pkceMatches(verifier, null));
});

test('scopes and roles', () => {
  assert.ok(oauth.hasScope('read write', 'write'));
  assert.ok(!oauth.hasScope('read', 'write'));
  assert.ok(!oauth.hasScope('readwrite', 'write'));
  for (const role of ['user', 'admin', 'moderator']) assert.ok(oauth.isActiveRole(role), role);
  for (const role of ['pending', 'pending_agreement', 'deactivated', 'system', undefined]) assert.ok(!oauth.isActiveRole(role), String(role));
});

test('issuer and resource URLs come from BASE_URL (or OAUTH_ISSUER)', () => {
  const saved = { BASE_URL: process.env.BASE_URL, OAUTH_ISSUER: process.env.OAUTH_ISSUER };
  try {
    delete process.env.OAUTH_ISSUER;
    process.env.BASE_URL = 'https://intranet.example.com/';
    assert.equal(oauth.issuer(), 'https://intranet.example.com');
    assert.equal(oauth.mcpResourceUrl(), 'https://intranet.example.com/api/mcp');
    assert.equal(oauth.resourceMetadataUrl(), 'https://intranet.example.com/.well-known/oauth-protected-resource/api/mcp');
    process.env.OAUTH_ISSUER = 'https://public.example.com';
    assert.equal(oauth.issuer(), 'https://public.example.com');
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
