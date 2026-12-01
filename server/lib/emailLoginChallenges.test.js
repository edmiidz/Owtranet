const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createEmailChallenge, validEmailCredential, redeemEmailChallenge } = require('./emailLoginChallenges');

const member = { id: 17, session_version: 2, role: 'user', account_type: 'human' };
const link = 'a'.repeat(64);
const challengeId = 'b'.repeat(32);

test('accepts exactly one high-entropy link or a challenge-bound six-digit string', () => {
  assert.ok(validEmailCredential({ token: link }));
  assert.ok(validEmailCredential({ challengeId, otp: '000009' }));
  for (const input of [
    {}, { otp: '000009' }, { challengeId, otp: 9 }, { challengeId, otp: '9000000' },
    { challengeId, otp: '12345x' }, { challengeId: 'x', otp: '123456' }, { token: '' },
    { token: link, challengeId, otp: '000009' }, { token: 'a'.repeat(65) }, { token: [link] },
  ]) assert.equal(validEmailCredential(input), false);
});

test('only digests reach storage; OTP verification binds the account and current generation', async (t) => {
  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'email-login-test-secret';
  t.after(() => { if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous; });
  let inserted;
  const credential = await createEmailChallenge({ execute: async (_sql, args) => { inserted = args; } }, member);
  const [id, version, issuedId, tokenHash, digest, attempts, minutes] = inserted;
  assert.equal(id, member.id);
  assert.equal(version, member.session_version);
  assert.equal(issuedId, credential.challengeId);
  assert.match(credential.token, /^[a-f0-9]{64}$/);
  assert.match(credential.otp, /^\d{6}$/);
  assert.equal(tokenHash, createHash('sha256').update(credential.token).digest('hex'));
  assert.ok(Buffer.isBuffer(digest) && digest.length === 32);
  assert.equal(inserted.includes(credential.otp), false);
  assert.equal(inserted.includes(credential.token), false);
  assert.equal(attempts, 5);
  assert.equal(minutes, 15);

  const account = { ...member, challengeRowId: 48, otp_digest: digest };
  const updates = [];
  const conn = {
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {},
    execute: async (sql) => {
      if (sql.startsWith('SELECT')) return [[account]];
      updates.push(sql);
      return [{ affectedRows: 1 }];
    },
  };
  const db = { getConnection: async () => conn };
  const entered = { challengeId: issuedId, otp: credential.otp };
  assert.equal((await redeemEmailChallenge(db, entered)).id, id);
  assert.match(updates[0], /SET used_at = NOW\(\)/);
  for (const changed of [{ id: id + 1 }, { id, session_version: version + 1 }]) {
    Object.assign(account, changed);
    updates.length = 0;
    assert.equal(await redeemEmailChallenge(db, entered), null);
    assert.equal(updates.length, 1);
    assert.match(updates[0], /attempts_remaining = attempts_remaining - 1/);
  }
});
