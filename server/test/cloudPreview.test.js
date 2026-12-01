const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const express = require('express');
const { configFor, begin, readPreview } = require('../lib/cloudPreview');
const cloudRouter = require('../routes/cloudPreview');

const env = {
  CLOUD_READ_PREVIEW: 'true',
  BASE_URL: 'https://lab.example.invalid',
  GOOGLE_CLIENT_ID: 'client',
  GOOGLE_CLIENT_SECRET: 'secret',
  GOOGLE_WORKSPACE_DOMAIN: 'example.invalid',
  MS365_TENANT_ID: '12345678-1234-1234-1234-123456789abc',
  MS365_CLIENT_ID: 'client',
  MS365_CLIENT_SECRET: 'secret',
};

function transport(options = {}) {
  const calls = [];
  const send = async (input, opts) => {
    const url = new URL(input);
    calls.push({ url, opts });
    assert.equal(opts.redirect, 'error');
    const ok = (data) => Response.json(data);
    if (opts.method === 'POST') {
      assert.equal(opts.body.get('grant_type'), 'authorization_code');
      assert.equal(opts.body.get('code_verifier'), options.verifier || opts.body.get('code_verifier'));
      return ok({ access_token: 'fixture-access', token_type: 'Bearer', scope: options.scope });
    }
    assert.equal(opts.headers.Authorization, 'Bearer fixture-access');
    if (options.onRead) options.onRead();
    if (url.hostname === 'openidconnect.googleapis.com')
      return ok({
        sub: 'id',
        email: 'user@example.invalid',
        email_verified: true,
        hd: options.domain || 'example.invalid',
      });
    if (url.pathname.endsWith('/messages') && url.hostname === 'gmail.googleapis.com') {
      assert.equal(url.searchParams.get('labelIds'), 'INBOX');
      return ok({ messages: [{ id: 'm1' }] });
    }
    if (url.pathname.endsWith('/messages/m1')) {
      assert.equal(url.searchParams.get('format'), 'metadata');
      return ok({
        id: 'm1',
        internalDate: '1780000000000',
        payload: {
          headers: [
            { name: 'Subject', value: 'Pilot inbox' },
            { name: 'From', value: 'sender' },
          ],
        },
      });
    }
    if (url.pathname.endsWith('/events')) {
      assert.equal(url.searchParams.get('singleEvents'), 'true');
      return ok({
        items: [
          { id: 'e1', summary: 'Pilot agenda', start: { date: '2026-11-19' }, end: { date: '2026-11-20' } },
        ],
      });
    }
    if (url.pathname === '/v1.0/me') return ok({ id: 'id', mail: 'user@example.invalid' });
    if (url.pathname.endsWith('/inbox/messages'))
      return ok({
        value: [{ id: 'm1', subject: 'Pilot inbox', from: { emailAddress: { address: 'sender' } } }],
      });
    if (url.pathname.endsWith('/calendarView')) {
      assert.equal(opts.headers.Prefer, 'outlook.timezone="UTC"');
      return ok({
        value: [
          {
            id: 'e1',
            subject: 'Pilot agenda',
            start: { dateTime: '2026-11-19T16:00:00' },
            end: { dateTime: '2026-11-19T17:00:00' },
          },
        ],
      });
    }
    throw new Error('Unexpected fixture endpoint ' + url.origin + url.pathname);
  };
  return { send, calls };
}

test('preview is explicitly configured per instance and per provider', () => {
  assert.equal(configFor('microsoft_365', { ...env, MS365_TENANT_ID: 'common' }), null);
  assert.equal(configFor('google_workspace', { ...env, CLOUD_READ_PREVIEW: 'false' }), null);
  assert.equal(configFor('google_workspace', { ...env, BASE_URL: 'http://lab.invalid' }), null);
  assert.equal(
    configFor('google_workspace', {
      ...env,
      GOOGLE_WORKSPACE_DOMAIN: '',
      GOOGLE_PREVIEW_TEST_EMAIL: 'fixture@gmail.com',
    }),
    null
  );
  assert.ok(
    configFor('google_workspace', {
      ...env,
      BASE_URL: 'http://localhost:3419',
      GOOGLE_WORKSPACE_DOMAIN: '',
      GOOGLE_PREVIEW_TEST_EMAIL: 'fixture@gmail.com',
    })
  );
});

for (const provider of ['google_workspace', 'microsoft_365']) {
  test(provider + ' connects with PKCE and reads only the scoped inbox and agenda', async () => {
    const cfg = configFor(provider, env);
    const { url, verifier, state } = begin(cfg);
    const params = new URL(url).searchParams;
    assert.equal(params.get('state'), state);
    assert.equal(
      params.get('code_challenge'),
      crypto.createHash('sha256').update(verifier).digest('base64url')
    );
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.ok(!params.has('client_secret'));
    assert.ok(!/offline|write/i.test(params.get('scope')));
    const { send } = transport({ verifier });
    const result = await readPreview(cfg, 'sample-code', verifier, send);
    assert.equal(result.account, 'user@example.invalid');
    assert.equal(result.messages[0].subject, 'Pilot inbox');
    assert.equal(result.events[0].title, 'Pilot agenda');
    assert.equal(
      result.events[0].start,
      provider === 'google_workspace' ? '2026-11-19' : '2026-11-19T16:00:00Z'
    );
    assert.ok(!JSON.stringify(result).includes('fixture-access'));
  });
}

test('Google partial grants stop before any resource request', async () => {
  const cfg = configFor('google_workspace', env);
  for (const declined of cfg.scopes) {
    const scope = cfg.scopes.filter((name) => name !== declined).join(' ');
    const { send, calls } = transport({ scope });
    await assert.rejects(readPreview(cfg, 'code', 'verifier', send), { status: 403 }, declined);
    assert.deepEqual(calls.map(({ url }) => url.href), [cfg.token]);
  }
});

test('Google accepts a full grant with the canonical email scope', async () => {
  const cfg = configFor('google_workspace', env);
  const scope = cfg.scopes
    .map((name) => (name === 'email' ? 'https://www.googleapis.com/auth/userinfo.email' : name))
    .join(' ');
  const { send } = transport({ scope });
  const preview = await readPreview(cfg, 'code', 'verifier', send);
  assert.equal(preview.messages[0].subject, 'Pilot inbox');
  assert.equal(preview.events[0].title, 'Pilot agenda');
});

test('an unapproved Workspace domain is rejected before reading mail or calendar', async () => {
  const { send, calls } = transport({ domain: 'unlisted.invalid' });
  await assert.rejects(readPreview(configFor('google_workspace', env), 'code', 'verifier', send), {
    status: 403,
  });
  assert.equal(calls.length, 2);
});

test('exchange is session-bound, one-time and rechecks membership after provider calls', async (t) => {
  let role = 'user';
  const db = {
    async execute() {
      return [[{ email_provider: 'microsoft_365', role, account_type: 'human', session_version: 1 }]];
    },
  };
  const app = express();
  app.use(express.json());
  const io = transport({
    onRead: () => {
      if (revoking) role = 'deactivated';
    },
  });
  let revoking = false;
  app.use(
    '/api/cloud-preview',
    cloudRouter({
      db,
      env,
      fetchImpl: io.send,
      authenticateToken(req, res, next) {
        if (!req.get('Authorization')) return res.sendStatus(401);
        req.user = { userId: 1 };
        req.sessionClaims = { sv: 1 };
        next();
      },
    })
  );
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/cloud-preview';
  const post = (action, body, token = 'A', provider = 'microsoft_365') =>
    fetch(base + '/' + provider + '/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(body),
    });
  const start = async () => (await (await post('start', {})).json()).state;
  assert.equal((await post('start', {}, 'A', 'google_workspace')).status, 403);
  const state = await start();
  assert.equal((await post('read', { code: 'code', state }, 'B')).status, 400);
  assert.equal((await post('read', { code: 'code', state })).status, 200);
  assert.equal((await post('read', { code: 'code', state })).status, 400);
  revoking = true;
  assert.equal((await post('read', { code: 'code', state: await start() })).status, 403);
  const returned = await fetch(base + '/return/microsoft_365?code=sample&state=' + state, {
    redirect: 'manual',
  });
  assert.equal(returned.status, 303);
  assert.ok(returned.headers.get('location').startsWith('/cloud-mail#'));
  assert.equal(returned.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(returned.headers.get('cache-control'), 'no-store');
});
