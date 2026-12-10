const test = require('node:test');
const assert = require('node:assert');
const { parseIssueQuery, buildIssueSearch } = require('../server/lib/githubIssueSearch');

const placeholders = sql => (sql.match(/\?/g) || []).length;

test('parseIssueQuery recognises number queries', () => {
  assert.deepStrictEqual(parseIssueQuery('42'), { number: 42, owner: null, repo: null });
  assert.deepStrictEqual(parseIssueQuery(' #42 '), { number: 42, owner: null, repo: null });
  assert.deepStrictEqual(parseIssueQuery('web#42'), { number: 42, owner: null, repo: 'web' });
  assert.deepStrictEqual(parseIssueQuery('acme/web-app#42'), { number: 42, owner: 'acme', repo: 'web-app' });
});

test('parseIssueQuery leaves words alone', () => {
  assert.strictEqual(parseIssueQuery('web42'), null);
  assert.strictEqual(parseIssueQuery('login bug'), null);
  assert.strictEqual(parseIssueQuery('42 bugs'), null);
  assert.strictEqual(parseIssueQuery(''), null);
  assert.strictEqual(parseIssueQuery('#'), null);
});

test('a bare number matches that number in every repo, never just one', () => {
  const { sql, params } = buildIssueSearch('42');
  assert.doesNotMatch(sql, /repo_name\s*(=|LIKE)/);
  assert.match(sql, /issue_number = \?/);
  assert.match(sql, /ORDER BY relevance_score DESC, repo_name ASC/);
  assert.strictEqual(placeholders(sql), params.length);
  // CASE number, WHERE number, title LIKE
  assert.deepStrictEqual(params, [42, 42, '%42%']);
});

test('repo#N narrows to repos with that name; owner/repo#N to one repo', () => {
  const short = buildIssueSearch('web#42');
  assert.strictEqual(placeholders(short.sql), short.params.length);
  assert.deepStrictEqual(short.params, [42, '%/web', 42, '%/web']);
  assert.doesNotMatch(short.sql, /title LIKE/);

  const full = buildIssueSearch('acme/web#42');
  assert.strictEqual(placeholders(full.sql), full.params.length);
  assert.deepStrictEqual(full.params, [42, 'acme/web', 42, 'acme/web']);
});

test('words must all match, in any order, with LIKE wildcards escaped', () => {
  const { sql, params } = buildIssueSearch('login 100%_ok');
  assert.strictEqual(placeholders(sql), params.length);
  assert.strictEqual(params[0], '%login 100\\%\\_ok%');
  assert.deepStrictEqual(params.slice(1), ['%login%', '%login%', '%100\\%\\_ok%', '%100\\%\\_ok%']);
  assert.match(sql, /\(title LIKE \? OR repo_name LIKE \?\) AND \(title LIKE \? OR repo_name LIKE \?\)/);
});

test('an empty query lists the most recently updated', () => {
  const { sql, params } = buildIssueSearch('  ');
  assert.deepStrictEqual(params, []);
  assert.match(sql, /ORDER BY updated_at DESC/);
});
