const test = require('node:test');
const assert = require('node:assert');
const { githubSyncRepos, issueRow, syncGithubIssues } = require('../server/lib/githubIssueSync');

const quiet = { log() {}, error() {} };

test('githubSyncRepos reads the list and drops malformed entries', () => {
  assert.deepStrictEqual(
    githubSyncRepos({ GITHUB_SYNC_REPOS: ' acme/web , acme/app,not-a-repo,,a/b/c' }),
    ['acme/web', 'acme/app']
  );
  assert.deepStrictEqual(githubSyncRepos({ GITHUB_ORG: 'acme', GITHUB_REPO: 'web' }), ['acme/web']);
  assert.deepStrictEqual(githubSyncRepos({}), []);
});

test('issueRow marks pull requests and converts dates to UTC wall-clock', () => {
  const row = issueRow({
    number: 7, title: 'Fix it', state: 'open', pull_request: { url: 'x' },
    assignee: { login: 'dev' }, labels: [{ name: 'bug' }], html_url: 'https://github.com/acme/web/pull/7',
    created_at: '2026-01-02T03:04:05Z', updated_at: '2026-01-03T03:04:05Z',
  }, 'acme/web');
  assert.deepStrictEqual(row, [
    7, 'Fix it', 'open', 1, 'dev', '[{"name":"bug"}]', 'https://github.com/acme/web/pull/7',
    '2026-01-02 03:04:05', '2026-01-03 03:04:05', 'acme/web',
  ]);
  assert.strictEqual(issueRow({ number: 1, created_at: 0, updated_at: 0 }, 'a/b')[3], 0);
});

// A fake pool that remembers upserts keyed by (repo, number), like the real unique key.
function fakeDb(storedCounts = {}) {
  const rows = new Map();
  const calls = [];
  return {
    rows, calls,
    async query(sql, params) { calls.push(['query', sql, params]); return [{ affectedRows: 0 }]; },
    async execute(sql, params) {
      calls.push(['execute', sql, params]);
      if (/^SELECT COUNT/.test(sql.trim())) {
        const n = storedCounts[params[0]] || 0;
        return [[{ n, since: n ? '2026-12-01T00:00:00Z' : null }]];
      }
      rows.set(`${params[9]}#${params[0]}`, params);
      return [{}];
    },
  };
}

function fakeOctokit(byRepo) {
  const requests = [];
  const listForRepo = () => {};
  return {
    requests,
    issues: { listForRepo },
    async paginate(fn, params) {
      assert.strictEqual(fn, listForRepo);
      requests.push(params);
      return byRepo[`${params.owner}/${params.repo}`] || [];
    },
  };
}

const issue = (number, title) => ({
  number, title, state: 'open', html_url: `https://example.com/${number}`,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});

test('the same number in two repos is stored twice', async () => {
  const db = fakeDb();
  const gh = fakeOctokit({ 'acme/web': [issue(42, 'web bug')], 'acme/app': [issue(42, 'app bug')] });
  const res = await syncGithubIssues(db, gh, { repos: ['acme/web', 'acme/app'], log: quiet });
  assert.deepStrictEqual(res, { repos: 2, issues: 2 });
  assert.strictEqual(db.rows.get('acme/web#42')[1], 'web bug');
  assert.strictEqual(db.rows.get('acme/app#42')[1], 'app bug');
});

test('empty repos get a full sync, stored repos an incremental one', async () => {
  const db = fakeDb({ 'acme/web': 10 });
  const gh = fakeOctokit({});
  await syncGithubIssues(db, gh, { repos: ['acme/web', 'acme/app'], log: quiet });
  assert.strictEqual(gh.requests[0].since, '2026-12-01T00:00:00Z');
  assert.strictEqual('since' in gh.requests[1], false);
  assert.strictEqual(gh.requests[1].state, 'all');
});

test('repos no longer configured are removed', async () => {
  const db = fakeDb();
  await syncGithubIssues(db, fakeOctokit({}), { repos: ['acme/web'], log: quiet });
  const del = db.calls.find(c => c[0] === 'query');
  assert.match(del[1], /DELETE FROM github_issues WHERE repo_name NOT IN \(\?\)/);
  assert.deepStrictEqual(del[2], [['acme/web']]);
});

test('one failing repo does not stop the others', async () => {
  const db = fakeDb();
  const gh = fakeOctokit({ 'acme/app': [issue(1, 'ok')] });
  const paginate = gh.paginate.bind(gh);
  gh.paginate = async (fn, params) => {
    if (params.repo === 'web') throw new Error('Not Found');
    return paginate(fn, params);
  };
  const res = await syncGithubIssues(db, gh, { repos: ['acme/web', 'acme/app'], log: quiet });
  assert.strictEqual(res.issues, 1);
  assert.ok(db.rows.has('acme/app#1'));
});
