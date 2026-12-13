// Unit tests for server/lib/emailIdentity.js. Run: npm test
// The database is stubbed; test/db/upgrade-test.sh covers real MySQL.
const test = require('node:test');
const assert = require('node:assert/strict');
const { findUsersByEmail, normalizeAlternateEmail, canonicalEmail } = require('../server/lib/emailIdentity');

// Made-up Gmail addresses (the Gmail rules need the real domain).
const GMAIL_DOMAIN = 'gmail.com';
const gmail = (local) => `${local}@${GMAIL_DOMAIN}`;

const sqlError = (code) => Object.assign(new Error(code), { code });

// Gmail canonical local part, mirroring canonicalLocalSql() in the module.
const localOf = (e) => e.toLowerCase().split('@')[0].split('+')[0].replace(/\./g, '');
const isGmail = (e) => /@(gmail|googlemail)\.com$/i.test(e);

/** Fake pool over a users list and an alternates list (or a missing table). */
function fakeDb({ users = [], alternates = [], noAltTable = false } = {}) {
  return {
    async execute(sql, params) {
      if (/FROM user_alternate_emails/.test(sql)) {
        if (noAltTable) throw sqlError('ER_NO_SUCH_TABLE');
        if (/WHERE email = \?/.test(sql)) return [alternates.filter(a => a.email === params[0])];
        return [alternates.filter(a => isGmail(a.email) && localOf(a.email) === params[0]).map(a => ({ id: a.user_id }))];
      }
      if (/FROM users WHERE id = \?/.test(sql)) return [users.filter(u => u.id === params[0])];
      if (/FROM users WHERE email = \? OR company_email = \?/.test(sql)) {
        return [users.filter(u => u.email === params[0] || u.company_email === params[0])];
      }
      if (/FROM users WHERE email = \?/.test(sql)) return [users.filter(u => u.email === params[0])];
      if (/FROM users WHERE SUBSTRING_INDEX/.test(sql)) {
        return [users.filter(u => isGmail(u.email) && localOf(u.email) === params[0]).map(u => ({ id: u.id }))];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

const ana = { id: 1, email: gmail('ana.lee'), company_email: 'ana@example.com' };
const bo = { id: 2, email: 'bo@example.org', company_email: null };

test('exact primary email still wins', async () => {
  const rows = await findUsersByEmail(fakeDb({ users: [ana, bo] }), ' Bo@Example.org ');
  assert.deepEqual(rows.map(r => r.id), [2]);
});

test('alternate email signs in to its account', async () => {
  const db = fakeDb({ users: [ana, bo], alternates: [{ user_id: 2, email: 'bo.work@example.net' }] });
  assert.deepEqual((await findUsersByEmail(db, 'BO.WORK@example.net')).map(r => r.id), [2]);
});

test('Gmail alternate matches ignoring dots and +tag', async () => {
  const db = fakeDb({ users: [ana, bo], alternates: [{ user_id: 2, email: gmail('bosecond') }] });
  assert.deepEqual((await findUsersByEmail(db, gmail('bo.second+x'))).map(r => r.id), [2]);
});

test('Gmail primary still matches ignoring dots', async () => {
  assert.deepEqual((await findUsersByEmail(fakeDb({ users: [ana, bo] }), gmail('analee'))).map(r => r.id), [1]);
});

test('ambiguous Gmail match across two accounts returns nothing', async () => {
  const db = fakeDb({ users: [ana, bo], alternates: [{ user_id: 2, email: gmail('ana.l.ee') }] });
  assert.deepEqual(await findUsersByEmail(db, gmail('analee+1')), []);
});

test('the same account reached twice is not ambiguous', async () => {
  const db = fakeDb({ users: [ana], alternates: [{ user_id: 1, email: gmail('a.nalee') }] });
  assert.deepEqual((await findUsersByEmail(db, gmail('an.alee'))).map(r => r.id), [1]);
});

test('missing alternates table falls back to the old behaviour', async () => {
  const db = fakeDb({ users: [ana, bo], noAltTable: true });
  assert.deepEqual(await findUsersByEmail(db, 'nobody@example.net'), []);
  assert.deepEqual((await findUsersByEmail(db, gmail('ana.l.ee'))).map(r => r.id), [1]);
});

test('company email only matches when asked', async () => {
  const db = fakeDb({ users: [ana, bo] });
  assert.deepEqual(await findUsersByEmail(db, 'ana@example.com'), []);
  assert.deepEqual((await findUsersByEmail(db, 'ana@example.com', { includeCompanyEmail: true })).map(r => r.id), [1]);
});

test('normalizeAlternateEmail', () => {
  assert.equal(normalizeAlternateEmail('  Some.One@Example.COM '), 'some.one@example.com');
  assert.equal(normalizeAlternateEmail('not an email'), null);
  assert.equal(normalizeAlternateEmail(''), null);
  assert.equal(canonicalEmail('Some.One+x@google' + 'mail.com'), gmail('someone'));
});
