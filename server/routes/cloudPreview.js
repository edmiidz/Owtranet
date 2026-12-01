const crypto = require('node:crypto');
const express = require('express');
const { providers, configFor, begin, readPreview, ProviderError } = require('../lib/cloudPreview');
const { isActiveMember } = require('../lib/sessionAuth');
const { DEFAULT_EMAIL_PROVIDER } = require('../lib/emailProvider');

module.exports = function cloudPreview({ db, authenticateToken, fetchImpl = fetch, env = process.env }) {
  const router = express.Router();
  // This opt-in single-process pilot retains only a short-lived PKCE verifier.
  // The access token is used during exchange and never stored or sent to a client.
  const pending = new Map();
  const now = () => Date.now();
  function prune() {
    for (const [key, entry] of pending) if (entry.expires <= now()) pending.delete(key);
  }
  router.use((req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    next();
  });
  router.get('/return/:provider', (req, res) => {
    const provider = req.params.provider;
    if (!configFor(provider, env)) return res.sendStatus(404);
    const { code, state, error } = req.query;
    const result = new URLSearchParams({ provider });
    if (
      !error &&
      typeof code === 'string' &&
      code.length <= 8192 &&
      typeof state === 'string' &&
      /^[\w-]{43}$/.test(state)
    ) {
      result.set('code', code);
      result.set('state', state);
    } else {
      result.set('cancelled', '1');
    }
    res.redirect(303, '/cloud-mail#' + result);
  });
  router.use(authenticateToken);
  async function selected(req) {
    const [[member]] = await db.execute('SELECT email_provider FROM users WHERE id = ?', [req.user.userId]);
    return member && (member.email_provider || DEFAULT_EMAIL_PROVIDER);
  }
  const sessionKey = (req) => crypto.createHash('sha256').update(req.get('Authorization')).digest('hex');
  router.post('/:provider/start', async (req, res) => {
    try {
      const config = configFor(req.params.provider, env);
      if (!config || (await selected(req)) !== config.provider) return res.sendStatus(403);
      prune();
      const key = sessionKey(req);
      if (!pending.has(key) && pending.size >= 1024) return res.sendStatus(503);
      const { state, verifier, url } = begin(config);
      pending.set(key, { state, verifier, provider: config.provider, expires: now() + 600000 });
      res.json({ url, state });
    } catch {
      res.status(503).json({ error: 'The connector is temporarily unavailable.' });
    }
  });
  router.post('/:provider/read', async (req, res) => {
    try {
      const provider = req.params.provider;
      if (!providers.includes(provider)) return res.sendStatus(404);
      const config = configFor(provider, env);
      const { code, state } = req.body;
      const key = sessionKey(req);
      prune();
      const entry = pending.get(key);
      if (
        !config ||
        !entry ||
        entry.state !== state ||
        entry.provider !== provider ||
        typeof code !== 'string' ||
        !code ||
        code.length > 8192
      )
        return res.status(400).json({ error: 'Start a new preview.' });
      pending.delete(key);
      if ((await selected(req)) !== provider) return res.sendStatus(403);
      const preview = await readPreview(config, code, entry.verifier, fetchImpl);
      // A member can change providers or lose their role while the provider responds.
      const [[member]] = await db.execute(
        'SELECT role, account_type, session_version, email_provider FROM users WHERE id = ?',
        [req.user.userId]
      );
      if (
        !member ||
        !isActiveMember(member) ||
        member.session_version !== req.sessionClaims.sv ||
        (member.email_provider || DEFAULT_EMAIL_PROVIDER) !== provider
      )
        return res.sendStatus(403);
      res.json(preview);
    } catch (error) {
      const status = error instanceof ProviderError && error.status === 429 ? 429 : 422;
      res
        .status(status)
        .json({
          error:
            status === 429
              ? 'Provider rate limit reached. Try again later.'
              : 'The provider could not open this preview. Check the account and permissions.',
        });
    }
  });
  return router;
};
