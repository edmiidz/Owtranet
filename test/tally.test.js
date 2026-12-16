const test = require('node:test');
const assert = require('node:assert');
const { marked } = require('marked');
const { dayOf, dayWindow, countableItems, creditMinutes, tallyDays, planReports, buildReport } = require('../server/lib/tally');

let count = 0;
const at = time => (time.includes('T') ? time : `2026-12-01T${time}:00Z`);
const commit = (time, title, extra = {}) => ({
  kind: 'commit', repo: 'example/web', ref: (++count).toString(16).padStart(40, '0'), title, at: at(time), ...extra
});
const issue = (time, ref, extra = {}) => ({ kind: 'issue', repo: 'example/web', ref, title: `Issue ${ref}`, at: at(time), ...extra });
const titles = items => items.map(i => i.title);
const minutes = (items, options) => creditMinutes(countableItems(items), options).map(i => i.minutes);
const UTC = { timezone: 'UTC', now: '2026-12-05T12:00:00Z' };

// ---- time

test('items far apart get the full minutes of their kind', () => {
  const items = [commit('09:00', 'a'), issue('11:00', 1)];
  assert.deepStrictEqual(minutes(items), [35, 20]);
  assert.deepStrictEqual(minutes(items, { minutesPerCommit: 50, minutesPerIssue: 10 }), [50, 10]);
});

test('a sooner next item credits only the gap; the last item is always full', () => {
  assert.deepStrictEqual(minutes([commit('09:00', 'a'), commit('09:12', 'b')]), [12, 35]);
  assert.deepStrictEqual(minutes([issue('09:00', 1), commit('09:19', 'b')]), [19, 35]);
  assert.deepStrictEqual(minutes([commit('09:00', 'a'), commit('09:35', 'b')]), [35, 35]);
});

test('a gap under 5 minutes credits 5, but never more than the item is worth', () => {
  assert.deepStrictEqual(minutes([commit('09:00', 'a'), commit('09:02', 'b'), commit('09:02', 'c')]), [5, 5, 35]);
  assert.deepStrictEqual(minutes([issue('09:00', 1), issue('09:01', 2)], { minutesPerIssue: 3 }), [3, 3]);
});

// ---- counted once

test('the same SHA or issue counts once, whatever repo or letter case it is listed under', () => {
  const c = commit('09:00', 'a');
  assert.strictEqual(countableItems([c, { ...c }, { ...c, repo: 'example/fork' }]).length, 1);
  assert.strictEqual(countableItems([issue('09:00', 1), issue('09:00', 1, { repo: 'Example/Web' })]).length, 1);
  assert.strictEqual(countableItems([issue('09:00', 1), issue('09:00', 1, { repo: 'example/api' })]).length, 2);
});

test('the same subject in two repos within 10 minutes counts once, as the earlier one', () => {
  const first = commit('09:00', 'Fix login\n\nbody');
  const copy = time => commit(time, 'Fix login', { repo: 'example/api' });
  assert.deepStrictEqual(countableItems([copy('09:10'), first]).map(i => i.ref), [first.ref]);
  assert.strictEqual(countableItems([first, copy('09:11')]).length, 2);
  assert.strictEqual(countableItems([first, commit('09:05', 'Fix login')]).length, 2, 'same repo: separate work');
  assert.strictEqual(countableItems([first, copy('09:01'), commit('09:02', 'Fix login', { repo: 'example/app' })]).length, 1);
});

test('one commit does not hide two separate commits of the other repo', () => {
  const api = { repo: 'example/api' };
  assert.strictEqual(countableItems([commit('09:00', 'wip'), commit('09:03', 'wip', api), commit('09:06', 'wip', api)]).length, 2);
});

test('a copy made just after midnight is still a copy', () => {
  const days = tallyDays([
    commit('2026-12-01T23:57:00Z', 'a'), commit('2026-12-02T00:03:00Z', 'a', { repo: 'example/api' })
  ], UTC);
  assert.deepStrictEqual(days.map(d => d.day), ['2026-12-01']);
});

// ---- pull requests and squash commits

test('PR commits count and their squash is skipped; with PR commits off, only the squash counts', () => {
  const items = [
    commit('09:00', 'step 1', { pullRequest: 7 }), commit('10:00', 'step 2', { pullRequest: 7 }),
    commit('15:00', 'Add search (#7)\n\n* step 1')
  ];
  assert.deepStrictEqual(titles(countableItems(items)), ['step 1', 'step 2']);
  assert.deepStrictEqual(titles(countableItems(items, { countPullRequestCommits: false })), ['Add search (#7)']);
});

test('a squash landing on a later run is skipped when the PR was counted before', () => {
  const squash = [commit('15:00', 'Add search (#7)')];
  const options = { countPullRequestCommits: true };
  assert.strictEqual(countableItems(squash, { ...options, countedPullRequests: ['Example/Web#7'] }).length, 0);
  assert.strictEqual(countableItems(squash, { ...options, countedPullRequests: ['example/api#7'] }).length, 1, 'other repo');
  assert.strictEqual(countableItems(squash, options).length, 1, 'PR never counted: keep the work');
  assert.strictEqual(countableItems(squash, { countPullRequestCommits: false, countedPullRequests: ['example/web#7'] }).length, 1, 'PR commits off');
});

test('commits on an unmerged PR and merge commits count like any other', () => {
  const items = [commit('09:00', 'draft', { pullRequest: 8 }), commit('11:00', 'Merge pull request #7 from example/search')];
  assert.deepStrictEqual(minutes(items), [35, 35]);
});

test('only a trailing (#N) marks a squash commit', () => {
  const options = { countPullRequestCommits: true, countedPullRequests: ['example/web#7'] };
  const kept = ['Follow-up to (#7) today', 'Revert "Add search (#7)"', 'Fixes #7'];
  assert.deepStrictEqual(titles(countableItems(kept.map((t, i) => commit(`1${i}:00`, t)), options)), kept);
});

test('a PR merged or rebased rather than squashed is not counted twice', () => {
  const options = { countPullRequestCommits: true };
  const inPr = commit('09:00', 'Tidy up (#7)', { pullRequest: 7 });
  const merged = { ...inPr, pullRequest: undefined };
  const rebased = commit('09:00', 'Tidy up (#7)');
  assert.deepStrictEqual(countableItems([merged, inPr], options).map(i => i.ref), [inPr.ref]);
  assert.deepStrictEqual(countableItems([rebased, inPr], options).map(i => i.ref), [inPr.ref]);
});

test('a force-pushed PR (new SHA, same subject and author date) is not counted twice', () => {
  const original = commit('09:00', 'Add search', { pullRequest: 7 });
  const rebased = commit('09:00', 'Add search', { pullRequest: 7 });
  assert.strictEqual(countableItems([original, rebased]).length, 1);
  assert.deepStrictEqual(countableItems([rebased], { counted: [{ ...original, minutes: 35 }] }), []);
});

// ---- earlier runs

test('what earlier runs counted is not returned, and neither are its copies', () => {
  const counted = [{ ...commit('09:05', 'Fix login'), minutes: 35 }];
  const earlierCopy = commit('09:00', 'Fix login', { repo: 'example/api' });
  const fresh = commit('11:00', 'New');
  assert.deepStrictEqual(titles(countableItems([{ ...counted[0] }, earlierCopy, fresh], { counted })), ['New']);
});

test('late items get only the minutes they add to the day', () => {
  const day = (countedItems, late) => tallyDays(late, { ...UTC, counted: countedItems })[0].items.map(i => i.minutes);
  const nine = { ...commit('09:00', 'a'), minutes: 35 };
  assert.deepStrictEqual(day([nine], [commit('09:10', 'b')]), [10]);
  assert.deepStrictEqual(day([nine], [commit('09:02', 'b'), commit('09:03', 'c')]), [0, 10]); // day: 5 + 5 + 35 = 45
  assert.deepStrictEqual(day([nine], [commit('12:00', 'b')]), [35]);
  assert.deepStrictEqual(day([nine], [commit('08:50', 'b')]), [10]);
});

test('planReports: late work joins yesterday\'s report, or waits if that was sent', () => {
  const late = commit('2026-12-03T09:00:00Z', 'late');
  const own = commit('2026-12-04T09:00:00Z', 'own');
  const reportedDays = new Set(['2026-12-03']);
  const plan = options => {
    const p = planReports([late, own], { ...UTC, ...options });
    return [p.reports.map(r => [r.day, r.minutes, ...titles(r.items)]), titles(p.waiting)];
  };
  assert.deepStrictEqual(plan({}), [[['2026-12-03', 35, 'late'], ['2026-12-04', 35, 'own']], []]);
  assert.deepStrictEqual(plan({ reportedDays }), [[['2026-12-04', 70, 'late', 'own']], []]);
  reportedDays.add('2026-12-04');
  assert.deepStrictEqual(plan({ reportedDays }), [[], ['late', 'own']]);
});

test('planReports: late work gets a report of its own if yesterday was quiet, unless it adds no time', () => {
  const reportedDays = new Set(['2026-12-01']);
  const nine = { ...commit('09:00', 'a'), minutes: 35 };
  const plan = item => planReports([item], { ...UTC, reportedDays, counted: [nine, { ...commit('09:07', 'z'), minutes: 35 }] });
  const p = plan(commit('15:00', 'late'));
  assert.deepStrictEqual(p.reports.map(r => [r.day, r.minutes]), [['2026-12-04', 35]]);
  assert.match(buildReport(p.reports[0], { timezone: 'UTC' }).content, /^- 2026-12-01 15:00 .* late — 35 min \(added late\)$/m);
  const none = plan(commit('09:01', 'adds nothing'));
  assert.deepStrictEqual([none.reports, titles(none.waiting)], [[], ['adds nothing']]);
});

// ---- days

test('days are the timezone\'s, and only finished ones count', () => {
  const items = [
    commit('2026-12-02T04:59:00Z', 'late on the 1st'), commit('2026-12-02T05:00:00Z', 'the 2nd'),
    commit('2026-12-03T05:00:00Z', 'today')
  ];
  const days = now => tallyDays(items, { timezone: 'America/Toronto', now }).map(d => [d.day, ...titles(d.items)]);
  assert.deepStrictEqual(days('2026-12-04T04:59:59Z'), [['2026-12-01', 'late on the 1st'], ['2026-12-02', 'the 2nd']]);
  assert.strictEqual(days('2026-12-04T05:00:00Z').length, 3);
});

test('startDate leaves out earlier days; the next day does not shorten the last item', () => {
  const items = [commit('2026-12-01T23:50:00Z', 'a'), commit('2026-12-02T00:10:00Z', 'b')];
  assert.deepStrictEqual(tallyDays(items, UTC).map(d => [d.day, d.minutes]), [['2026-12-01', 35], ['2026-12-02', 35]]);
  assert.deepStrictEqual(tallyDays(items, { ...UTC, startDate: '2026-12-02' }).map(d => d.day), ['2026-12-02']);
});

test('dayWindow is exact, including days when clocks change', () => {
  const window = (day, tz) => { const w = dayWindow(day, tz); return [w.start.toISOString(), (w.end - w.start) / 3600000]; };
  assert.deepStrictEqual(window('2026-12-01', 'UTC'), ['2026-12-01T00:00:00.000Z', 24]);
  assert.deepStrictEqual(window('2026-03-08', 'America/Toronto'), ['2026-03-08T05:00:00.000Z', 23]);
  assert.deepStrictEqual(window('2026-11-01', 'America/Toronto'), ['2026-11-01T04:00:00.000Z', 25]);
  assert.deepStrictEqual(window('2026-12-01', 'Asia/Kolkata'), ['2026-11-30T18:30:00.000Z', 24]);
  assert.deepStrictEqual(window('2026-12-01', 'Pacific/Kiritimati'), ['2026-11-30T10:00:00.000Z', 24]);
  // Clocks go from 00:00 to 01:00, so this day has no midnight
  assert.deepStrictEqual(window('2018-11-04', 'America/Sao_Paulo'), ['2018-11-04T03:00:00.000Z', 23]);
  const { start, end } = dayWindow('2026-11-01', 'America/Toronto');
  assert.strictEqual(dayOf(end - 1, 'America/Toronto'), '2026-11-01');
  assert.strictEqual(dayOf(start - 1, 'America/Toronto'), '2026-10-31');
  assert.throws(() => dayWindow('yesterday', 'UTC'), /YYYY-MM-DD/);
});

test('unusable input is an error, not a silently missing item', () => {
  assert.throws(() => tallyDays([commit('09:00', 'a', { at: 'soon' })], UTC), /no valid date/);
  assert.throws(() => tallyDays([commit('09:00', 'a', { kind: 'review' })], UTC), /Unknown activity kind/);
  assert.throws(() => tallyDays([], { now: new Date() }), /timezone is required/);
  assert.throws(() => tallyDays([], { now: new Date(), timezone: 'Mars/Base' }), RangeError);
});

// ---- report

const reportFor = (items, options = {}) => buildReport(tallyDays(items, UTC)[0], { timezone: 'UTC', ...options });

test('report format', () => {
  const r = reportFor([
    commit('09:00', 'Fix login', { ref: 'a'.repeat(40) }),
    commit('09:12', 'Add tests', { ref: 'b'.repeat(40), repo: 'example/api' }),
    issue('14:00', 12)
  ], { hourlyRate: 100, currency: 'EUR' });
  assert.deepStrictEqual({ ...r, content: undefined }, { title: 'GitHub work 2026-12-01', date: '2026-12-01', amount: 111.67, content: undefined });
  assert.strictEqual(r.content, `**Time:** 1 h 7 min (2 commits, 1 issue)

**Value:** 1 h 7 min at 100 EUR/h = 111.67 EUR

**Repositories**

- example/api: 1 commit, 35 min
- example/web: 1 commit, 1 issue, 32 min

**Commits** (times in UTC)

- 09:00 [web@aaaaaaa](https://github.com/example/web/commit/${'a'.repeat(40)}) Fix login — 12 min
- 09:12 [api@bbbbbbb](https://github.com/example/api/commit/${'b'.repeat(40)}) Add tests — 35 min

**Issues created** (times in UTC)

- 14:00 [web\\#12](https://github.com/example/web/issues/12) Issue 12 — 20 min`);
});

test('the order items arrive in does not change the report', () => {
  const items = [commit('09:00', 'a'), commit('09:00', 'b'), issue('09:00', 3), commit('10:00', 'c')];
  assert.deepStrictEqual(reportFor(items), reportFor([...items].reverse()));
});

test('without a rate there is no amount, so an admin sets the value', () => {
  const r = reportFor([commit('09:00', 'a')]);
  assert.strictEqual(r.amount, undefined);
  assert.match(r.content, /no hourly rate is set/);
});

test('long days list 20 commits and 10 issues but count everything', () => {
  const hhmm = n => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  const r = reportFor([
    ...Array.from({ length: 23 }, (_, i) => commit(hhmm(i * 35), `c${i}`)),
    ...Array.from({ length: 12 }, (_, i) => issue(hhmm(900 + i * 20), i + 1))
  ]);
  assert.strictEqual(r.content.match(/\/commit\//g).length, 20);
  assert.strictEqual(r.content.match(/\/issues\//g).length, 10);
  assert.match(r.content, /and 3 more/);
  assert.match(r.content, /and 2 more/);
  assert.match(r.content, /\(23 commits, 12 issues\)/);
});

test('commit subjects are shown as typed, not rendered', () => {
  const nasty = '![x](https://example.com/t.png) <img src=x> **b** [[Wiki]] `c` &amp; a_b_c';
  const { content } = reportFor([commit('09:00', nasty), commit('12:00', 'y'.repeat(300))]);
  const html = marked.parse(content);
  assert.doesNotMatch(html, /<img|<strong>b|<code>/);
  assert.ok(!content.includes('[['), 'the forum would turn [[ ]] into a wiki link');
  assert.ok(html.includes('&lt;img src=x&gt; **b** [[Wiki]] `c` &amp;amp; a_b_c'));
  assert.ok(content.includes(`${'y'.repeat(119)}…`) && !content.includes('y'.repeat(120)));
});
