const test = require('node:test');
const assert = require('node:assert');
const { Octokit } = require('@octokit/rest');
const { fetchActivity } = require('../server/lib/tallyGithub');

const SINCE = new Date('2026-12-01T00:00:00Z');
const commit = (sha, date, login = 'Dev') => ({
  sha, commit: { message: `msg ${sha}`, author: { date } }, author: login && { login }
});

// The real Octokit on a fake GitHub: routes[path] is a list of pages, or an HTTP status.
function github(routes) {
  const requests = [];
  const fetch = async url => {
    const { pathname, searchParams } = new URL(url);
    const page = Number(searchParams.get('page') || 1);
    requests.push(`${pathname} ${page}`);
    const pages = routes[pathname];
    const json = (body, status, headers = {}) => new Response(JSON.stringify(body), {
      status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
    if (typeof pages === 'number') return json({ message: 'refused' }, pages);
    const next = pages && pages[page] && `<https://api.github.com${pathname}?page=${page + 1}>; rel="next"`;
    return json((pages || [[]])[page - 1], 200, next ? { link: next } : {});
  };
  const log = { debug() {}, info() {}, warn() {}, error() {} };
  return { requests, octokit: new Octokit({ request: { fetch }, log }) };
}

test('reads commits, pull request commits and issues, with whose they are', async () => {
  const { octokit } = github({
    '/repos/acme/web/commits': [[commit('a1', '2026-12-01T09:00:00Z')], [commit('a2', '2026-12-01T10:00:00Z', 'Other')]],
    '/repos/acme/web/pulls': [[{ number: 7, updated_at: '2026-12-02T00:00:00Z' }]],
    '/repos/acme/web/pulls/7/commits': [[commit('b1', '2026-12-01T11:00:00Z')]],
    '/repos/acme/web/issues': [[
      { number: 3, title: 'Bug', created_at: '2026-12-01T12:00:00Z', user: { login: 'DEV' } },
      { number: 7, title: 'A PR', created_at: '2026-12-01T12:00:00Z', user: { login: 'dev' }, pull_request: {} }
    ]]
  });
  assert.deepStrictEqual(await fetchActivity(octokit, ['acme/web'], SINCE), [
    { kind: 'commit', repo: 'acme/web', ref: 'a1', title: 'msg a1', at: '2026-12-01T09:00:00Z', login: 'dev' },
    { kind: 'commit', repo: 'acme/web', ref: 'a2', title: 'msg a2', at: '2026-12-01T10:00:00Z', login: 'other' },
    { kind: 'commit', repo: 'acme/web', ref: 'b1', title: 'msg b1', at: '2026-12-01T11:00:00Z', login: 'dev', pullRequest: 7 },
    { kind: 'issue', repo: 'acme/web', ref: '3', title: 'Bug', at: '2026-12-01T12:00:00Z', login: 'dev' }
  ]);
});

test('leaves out what is older, and commits with no GitHub account', async () => {
  const { octokit } = github({
    '/repos/acme/web/commits': [[commit('a1', '2026-11-30T09:00:00Z'), commit('a2', '2026-12-01T09:00:00Z', null)]],
    '/repos/acme/web/issues': [[{ number: 3, title: 'Old, updated now', created_at: '2026-01-01T00:00:00Z', user: { login: 'dev' } }]]
  });
  assert.deepStrictEqual(await fetchActivity(octokit, ['acme/web'], SINCE), []);
});

test('keeps older commits of a pull request updated since', async () => {
  const { octokit } = github({
    '/repos/acme/web/pulls': [[{ number: 7, updated_at: '2026-12-02T00:00:00Z' }]],
    '/repos/acme/web/pulls/7/commits': [[commit('b1', '2026-11-28T09:00:00Z')]]
  });
  const items = await fetchActivity(octokit, ['acme/web'], SINCE);
  assert.deepStrictEqual(items.map(i => [i.ref, i.pullRequest]), [['b1', 7]]);
});

test('stops listing pull requests at the first one not updated since', async () => {
  const { octokit, requests } = github({
    '/repos/acme/web/pulls': [
      [{ number: 9, updated_at: '2026-12-02T00:00:00Z' }, { number: 8, updated_at: '2026-11-01T00:00:00Z' }],
      [{ number: 7, updated_at: '2026-10-01T00:00:00Z' }]
    ]
  });
  await fetchActivity(octokit, ['acme/web'], SINCE);
  assert.deepStrictEqual(requests.filter(r => r.includes('pulls')), ['/repos/acme/web/pulls 1', '/repos/acme/web/pulls/9/commits 1']);
});

test('an empty repo or disabled issues is fine; any other error is thrown', async () => {
  const ok = github({ '/repos/acme/web/commits': 409, '/repos/acme/web/issues': 410 });
  assert.deepStrictEqual(await fetchActivity(ok.octokit, ['acme/web'], SINCE), []);
  for (const path of ['commits', 'pulls', 'issues']) {
    const { octokit } = github({ [`/repos/acme/web/${path}`]: 403 });
    await assert.rejects(fetchActivity(octokit, ['acme/app', 'acme/web'], SINCE), /Could not read acme\/web/);
  }
});
