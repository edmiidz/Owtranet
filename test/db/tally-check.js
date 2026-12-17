#!/usr/bin/env node
// Tally runs against a real MySQL database and a pretend GitHub: nothing may be
// credited twice or lost across re-runs, late commits, crashes and outages.
// Called by upgrade-test.sh on the fresh and the upgraded database, which are
// dropped afterwards. Don't run it on a database you want to keep: it empties
// the Tally tables. Exit 1 on failure.
const assert = require('node:assert');
const mysql = require('mysql2/promise');
const { runTally } = require('../../server/lib/tallyRun');

const ANN = 900201;
const BEN = 900202;
const quiet = { log() {}, error() {} };

(async () => {
  if (!/^owt_(test|mut)/.test(process.env.DB_NAME || '')) throw new Error('Refusing to run: DB_NAME must start with owt_test');
  const db = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || process.env.MYSQL_PWD,
    database: process.env.DB_NAME,
    timezone: '-07:00', // stored times must not depend on this
  });

  // ---- pretend GitHub
  let gh;
  let sha = 0;
  const commit = (login, at, title, number) => {
    const c = { sha: (++sha).toString(16).padStart(40, '0'), commit: { message: title, author: { date: at } }, author: { login } };
    if (number) (gh.pulls[number] ||= []).push(c); else gh.commits.push(c);
    return c;
  };
  const octokit = {
    repos: { listCommits: 'commits' }, pulls: { list: 'pulls', listCommits: 'pullCommits' }, issues: { listForRepo: 'issues' },
    async paginate(route, params, map) {
      if (gh.down) throw new Error('GitHub is down');
      if (route === 'commits') return gh.commits;
      if (route === 'issues') return gh.issues;
      if (route === 'pullCommits') return gh.pulls[params.pull_number];
      return map({ data: Object.keys(gh.pulls).map(n => ({ number: Number(n), updated_at: '2099-01-01T00:00:00Z' })) }, () => {});
    }
  };
  const deps = { markdownToHtml: s => s, slugify: s => s, baseCurrency: 'USD' };
  const config = { repos: ['acme/web'], timezone: 'America/Toronto', startDate: '2026-12-01', hourlyRate: 60 }; // 1 per minute
  const run = (now, options = {}) => runTally({ db, octokit, deps, config, now: new Date(now), log: quiet, ...options });
  const reports = async () => (await db.query(
    `SELECT nominee_user_id AS u, DATE_FORMAT(deliverable_date, '%Y-%m-%d') AS day, amount, content, external_id AS k, status, investment_category AS cat
       FROM deliverables WHERE external_id LIKE 'tally:%' ORDER BY deliverable_date, nominee_user_id`))[0];
  const summary = async () => (await reports()).map(r => `${r.u === ANN ? 'ann' : 'ben'} ${r.day} ${Number(r.amount)}`);

  const reset = async () => {
    gh = { commits: [], pulls: {}, issues: [], down: false };
    await db.query("DELETE FROM deliverables WHERE external_id LIKE 'tally:%'");
    await db.query('DELETE FROM tally_items');
    await db.query('DELETE FROM tally_reports');
    await db.query("DELETE FROM system_settings WHERE setting_key = 'tally_read_through'");
    await db.query('DELETE FROM users WHERE id IN (?)', [[ANN, BEN]]);
    await db.query(`INSERT INTO users (id, name, email, password, role, github_username) VALUES
      (?, 'Ann', 'ann@example.com', 'x', 'user', '@Ann-Dev'), (?, 'Ben', 'ben@example.com', 'x', 'user', 'ben')`, [ANN, BEN]);
  };
  let failed = 0;
  const check = async (label, fn) => {
    try { await reset(); await fn(); console.log(`✓ ${label}`); } catch (e) { failed++; console.error(`✗ ${label}: ${e.stack}`); }
  };

  // Evening of Dec 2 in UTC is still Dec 1 in Toronto, 3 AM UTC included.
  const DEC2 = '2026-12-02T12:00:00Z', DEC3 = '2026-12-03T12:00:00Z', DEC4 = '2026-12-04T12:00:00Z';
  try {
    await db.query("INSERT IGNORE INTO users (id, name, email, password, role) VALUES (1, 'System', 'system@example.com', 'x', 'system')");

    await check('one report per member and day; a re-run and an unfinished day add nothing', async () => {
      commit('Ann-Dev', '2026-12-01T14:00:00Z', 'a');
      commit('ann-dev', '2026-12-02T03:00:00Z', 'late evening');
      commit('ben', '2026-12-01T15:00:00Z', 'b');
      commit('ben', '2026-12-02T11:00:00Z', 'today');
      commit('stranger', '2026-12-01T15:00:00Z', 'c');
      commit('ben', '2026-11-30T15:00:00Z', 'before the start date');
      assert.deepStrictEqual(await run(DEC2), { submitted: 2, failed: 0 });
      assert.deepStrictEqual(await summary(), ['ann 2026-12-01 70', 'ben 2026-12-01 35']);
      const [first] = await reports();
      assert.deepStrictEqual([first.k, first.status, first.cat], [`tally:${ANN}:2026-12-01`, 'pending', 'sweat_equity']);
      assert.match(first.content, /- 22:00 .* late evening — 35 min/);
      assert.deepStrictEqual(await run(DEC2), { submitted: 0, failed: 0 });
      assert.strictEqual((await reports()).length, 2);
    });

    await check('a commit pushed late goes into the next report, once, with only the time it adds', async () => {
      commit('ben', '2026-12-01T15:00:00Z', 'on time');
      await run(DEC2);
      commit('ben', '2026-12-01T15:10:00Z', 'pushed late');
      await run(DEC2); // yesterday's report is out: it waits
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35']);
      commit('ben', '2026-12-02T15:00:00Z', 'next day');
      await run(DEC3);
      await run(DEC3);
      await run(DEC4);
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35', 'ben 2026-12-02 45']);
      assert.match((await reports())[1].content, /- 2026-12-01 10:10 .* pushed late — 10 min \(added late\)/);
    });

    await check('a crash after saving, before or after submitting, neither loses nor repeats the report', async () => {
      commit('ben', '2026-12-01T15:00:00Z', 'work');
      const broken = { ...deps, markdownToHtml() { throw new Error('crash'); } };
      assert.deepStrictEqual(await run(DEC2, { deps: broken }), { submitted: 0, failed: 1 });
      assert.deepStrictEqual(await summary(), []);
      commit('ben', '2026-12-01T18:00:00Z', 'found in between'); // must not slip into the saved report
      assert.deepStrictEqual(await run(DEC2), { submitted: 1, failed: 0 });
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35']);
      await db.query('UPDATE tally_reports SET submitted_at = NULL, deliverable_id = NULL'); // died before marking it
      assert.deepStrictEqual(await run(DEC3), { submitted: 2, failed: 0 });
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35', 'ben 2026-12-02 35']);
    });

    await check('after a long GitHub outage nothing is missing', async () => {
      await run(DEC2);
      commit('ben', '2026-12-02T15:00:00Z', 'during the outage');
      gh.down = true;
      for (const day of ['03', '04', '05', '06', '07', '08', '09']) {
        await assert.rejects(run(`2026-12-${day}T12:00:00Z`), /Could not read acme\/web.*GitHub is down/);
      }
      gh.down = false;
      await run('2026-12-10T12:00:00Z');
      assert.deepStrictEqual(await summary(), ['ben 2026-12-02 35']);
    });

    await check('a squash commit landing later, or under another name, is not counted again', async () => {
      commit('ben', '2026-12-01T15:00:00Z', 'step', 7);
      await run(DEC2);
      gh.pulls = {};
      commit('Ann-Dev', '2026-12-02T15:00:00Z', 'Add search (#7)');
      commit('ben', '2026-12-02T16:00:00Z', 'Add search (#7)');
      await run(DEC3);
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35']);
    });

    await check('a pull request from before the start date is not counted when it is squash-merged after it', async () => {
      commit('ben', '2026-11-28T15:00:00Z', 'step', 7);
      commit('ben', '2026-12-01T15:00:00Z', 'Add search (#7)');
      commit('ben', '2026-12-01T18:00:00Z', 'other work');
      await run(DEC2);
      await run(DEC3);
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35']);
      assert.doesNotMatch((await reports())[0].content, /Add search/);
    });

    await check('a squash commit counts if its own commits were pushed too late to count', async () => {
      await run(DEC2);
      await run('2026-12-10T12:00:00Z');
      commit('ben', '2026-12-03T15:00:00Z', 'step', 7);
      commit('ben', '2026-12-10T15:00:00Z', 'Add search (#7)');
      await run('2026-12-11T12:00:00Z');
      assert.deepStrictEqual(await summary(), ['ben 2026-12-10 35']);
    });

    await check('a GitHub username moving to another member does not credit its work again', async () => {
      commit('ben', '2026-12-01T15:00:00Z', 'work');
      await run(DEC2);
      await db.query("UPDATE users SET github_username = NULL WHERE id = ?", [BEN]);
      await db.query("UPDATE users SET github_username = 'ben' WHERE id = ?", [ANN]);
      await run(DEC3);
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35']);
    });

    await check('deleting a report does not bring it back', async () => {
      commit('ben', '2026-12-01T15:00:00Z', 'work');
      await run(DEC2);
      await db.query("DELETE FROM deliverables WHERE external_id LIKE 'tally:%'");
      await run(DEC2);
      assert.deepStrictEqual(await summary(), []);
    });

    await check('simultaneous runs submit once, and a dry run writes nothing', async () => {
      commit('ben', '2026-12-01T15:00:00Z', 'work');
      const dry = await run(DEC2, { dryRun: true });
      assert.deepStrictEqual(dry.reports.map(r => [r.userId, r.date, r.amount]), [[BEN, '2026-12-01', 35]]);
      const [[rows]] = await db.query(`SELECT (SELECT COUNT(*) FROM tally_items) + (SELECT COUNT(*) FROM tally_reports)
        + (SELECT COUNT(*) FROM system_settings WHERE setting_key = 'tally_read_through') AS n`);
      assert.strictEqual(Number(rows.n), 0);
      await Promise.all(Array.from({ length: 5 }, () => run(DEC2)));
      assert.deepStrictEqual(await summary(), ['ben 2026-12-01 35']);
    });

    await check('--member and --since: only that member, further back, without hiding anything from normal runs', async () => {
      await run(DEC2);
      await run('2026-12-10T12:00:00Z');
      commit('ben', '2026-12-03T15:00:00Z', 'old, repo added later');
      commit('Ann-Dev', '2026-12-09T15:00:00Z', 'ann yesterday');
      const now = '2026-12-10T12:00:00Z';
      await run(now, { member: 'BEN' });
      assert.deepStrictEqual(await summary(), [], 'older than 3 days');
      await run(now, { member: 'BEN', since: '2026-12-02' });
      assert.deepStrictEqual(await summary(), ['ben 2026-12-03 35']);
      await run('2026-12-20T12:00:00Z', { member: String(BEN) });
      commit('Ann-Dev', '2026-12-12T15:00:00Z', 'ann later');
      await run('2026-12-20T12:00:00Z');
      assert.deepStrictEqual(await summary(), ['ben 2026-12-03 35', 'ann 2026-12-12 35'], 'the partial run did not move progress');
      await assert.rejects(run(now, { member: 'nobody' }), /No active member/);
      await assert.rejects(run(now, { since: '2026-11-01' }), /before the start date/);
    });
  } finally {
    await reset();
    await db.query('DELETE FROM users WHERE id IN (?)', [[ANN, BEN]]);
    await db.end();
  }
  if (failed) { console.error(`${failed} Tally check(s) failed`); process.exit(1); }
  console.log('✅ Tally neither repeats nor loses work');
})().catch(e => { console.error(e); process.exit(1); });
