const assert = require('node:assert/strict');
const { test } = require('node:test');
const jwt = require('jsonwebtoken');
const {
  canSignIn, isActiveMember, resolveSessionAccount, signSession, verifySession, crmConfig, signCrmIdentity, verifyCrmIdentity,
} = require('./sessionAuth');

const user = { id: 43, role: 'admin', account_type: 'human', email: 'member@example.invalid', session_version: 4 };

test('only active humans have member access; pending agreements allow restricted sign-in', () => {
  for (const role of ['admin', 'moderator', 'user']) assert.ok(isActiveMember({ ...user, role }));
  for (const role of ['pending', 'system', 'deactivated', null]) assert.equal(canSignIn({ ...user, role }), false);
  assert.equal(canSignIn({ ...user, account_type: 'ai_agent' }), false);
  assert.equal(isActiveMember({ ...user, role: 'pending_agreement' }), false);
  assert.equal(canSignIn({ ...user, role: 'pending_agreement' }), true);
});

test('workspace session has a bounded lifetime, typed audience and account version; legacy sessions require sign-in', (t) => {
  const before = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'synthetic-test-signing-key';
  t.after(() => { if (before === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = before; });
  const claims = verifySession(signSession(user));
  assert.equal(claims.userId, user.id);
  assert.equal(claims.sv, 4);
  assert.equal(claims.exp - claims.iat, 7 * 86400);
  assert.equal(claims.role, undefined);
  assert.equal(verifySession(jwt.sign({ userId: user.id, role: 'admin' }, process.env.JWT_SECRET)), null);
});

test('an issued session resolves current authority and is retired on version change, deactivation or deletion', async () => {
  let stored = { ...user, role: 'moderator', hourly_rate: '25.00' };
  const db = { execute: async (_sql, [id]) => [[...(stored?.id === id ? [stored] : [])]] };
  const session = { userId: user.id, sv: user.session_version };
  assert.equal((await resolveSessionAccount(db, session)).role, 'moderator');
  stored = { ...stored, role: 'user', hourly_rate: '10.00' };
  assert.equal((await resolveSessionAccount(db, session)).hourly_rate, '10.00');
  stored.session_version++;
  assert.equal(await resolveSessionAccount(db, session), null);
  const renewed = { ...session, sv: stored.session_version };
  assert.ok(await resolveSessionAccount(db, renewed));
  stored.role = 'deactivated';
  assert.equal(await resolveSessionAccount(db, renewed), null);
  stored = null;
  assert.equal(await resolveSessionAccount(db, renewed), null);
});

test('CRM returns identity only, has a distinct key and audience, and cannot outlive the parent', (t) => {
  const original = { ...process.env };
  Object.assign(process.env, {
    JWT_SECRET: 'workspace-fixture-secret-value-123456789',
    CRM_JWT_SECRET: 'crm-fixture-secret-value-123456789',
    CRM_CALLBACK_URL: 'https://crm.example.invalid/callback',
  });
  t.after(() => {
    for (const key of ['JWT_SECRET', 'CRM_JWT_SECRET', 'CRM_CALLBACK_URL']) {
      if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
    }
  });
  const { key, callback } = crmConfig();
  assert.equal(callback, 'https://crm.example.invalid/callback');
  const workspace = signSession(user, '1m');
  const session = verifySession(workspace);
  const identity = signCrmIdentity({ userId: user.id, email: user.email }, session, key);
  assert.equal(verifySession(identity), null);
  assert.equal(verifyCrmIdentity(workspace, key), null);
  const crm = verifyCrmIdentity(identity, key);
  assert.equal(crm.scope, 'identity');
  assert.equal(crm.aud, 'owtranet-crm');
  assert.equal(crm.role, undefined);
  assert.equal(crm.exp, session.exp);
  process.env.CRM_CALLBACK_URL = 'http://crm.example.invalid/callback';
  assert.equal(crmConfig(), null);
  process.env.CRM_CALLBACK_URL = callback;
  process.env.CRM_JWT_SECRET = process.env.JWT_SECRET;
  assert.equal(crmConfig(), null);
  delete process.env.CRM_JWT_SECRET;
  assert.equal(crmConfig(), null);
});
