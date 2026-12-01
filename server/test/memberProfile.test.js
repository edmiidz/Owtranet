const test = require('node:test');
const assert = require('node:assert/strict');
const { getMemberProfile } = require('../lib/memberProfile');

function profileDb(role = 'user') {
  const queries = [];
  const db = {
    async execute(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('SELECT u.id')) return [[{ id: 8, role, account_type: 'human', github_username: null }]];
      if (sql.includes('SELECT email,')) return [[{ email: 'private@example.invalid' }]];
      if (sql.includes('SUM(')) return [[{ total_investment: '4.5' }]];
      if (sql.includes('FROM posts')) return [[]];
      throw new Error('Unexpected query');
    },
  };
  return { db, queries };
}

test('directory profiles omit private enrichment, owners and admins can read it', async () => {
  for (const [userId, role, privateFields] of [[9, 'user', false], [8, 'user', true], [9, 'admin', true]]) {
    const { db, queries } = profileDb();
    const profile = await getMemberProfile(db, 'id:8', { userId, role });
    assert.equal(Object.hasOwn(profile, 'email'), privateFields);
    assert.equal(Object.hasOwn(profile, 'total_investment'), privateFields);
    assert.equal(queries.some(q => q.sql.includes('FROM deliverables')), privateFields);
    const posts = queries.find(q => q.sql.includes('FROM posts'));
    assert.deepEqual(posts.params, [8, userId, userId, userId]);
  }
});

test('unlisted accounts and malformed numeric lookups do not disclose profiles', async () => {
  const { db, queries } = profileDb('deactivated');
  const viewer = { userId: 2, role: 'user' };
  assert.equal(await getMemberProfile(db, 'id:8other', viewer), null);
  assert.equal(queries.length, 0);
  assert.equal(await getMemberProfile(db, 'id:8', viewer), null);
  assert.equal(queries.length, 1);
});
