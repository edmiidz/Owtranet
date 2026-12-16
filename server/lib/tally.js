/**
 * Tally: turns one member's GitHub commits and issues into a timed report per
 * day. Only the calculation: no database, no network, no clock except the `now`
 * it is given, so the same input always gives the same report.
 *
 * An activity item:
 *   { kind: 'commit', repo: 'owner/name', ref: <full SHA>, title: <message>,
 *     at: <author date>, pullRequest?: <number> }
 *   { kind: 'issue',  repo: 'owner/name', ref: <number>,   title, at: <created> }
 * `pullRequest` is set on a commit read from a pull request's commit list, and
 * absent on one read from the default branch. A commit found in both places is
 * passed twice; it is counted once.
 *
 * Rules, in the order they apply:
 *   1. The same commit (SHA) or issue (repo#number) counts once.
 *   2. Every commit counts the same: merge commits, and commits on pull requests
 *      whether merged or not. Only the squash commit that lands for a counted PR
 *      (subject ends "(#N)") is skipped, and a rebased copy: it's the same work.
 *   3. The same subject committed to two repos within 10 minutes counts once.
 *   4. Days are the instance's, and only finished days count.
 *   5. An item is worth its kind's minutes, or only the gap to the day's next
 *      item if that comes sooner, but at least 5 minutes.
 */
const DEFAULT_MINUTES = { commit: 35, issue: 20 };
const MIN_CREDIT_MINUTES = 5;
const CROSS_REPO_WINDOW_MS = 10 * 60 * 1000;
const MAX_COMMITS_LISTED = 20;
const MAX_ISSUES_LISTED = 10;
const MAX_TITLE_CHARS = 120;
const MAX_SUBJECT_CHARS = 250; // fits tally_items.title, so stored and fetched subjects compare equal
const HOUR_MS = 60 * 60 * 1000;

// ---------------------------------------------------------------- days

const formatters = new Map();
function localParts(date, timezone) {
  if (!formatters.has(timezone)) {
    formatters.set(timezone, new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
    }));
  }
  return Object.fromEntries(formatters.get(timezone).formatToParts(date).map(p => [p.type, p.value]));
}

/** The day (YYYY-MM-DD) an instant falls on in `timezone`. */
function dayOf(date, timezone) {
  const p = localParts(new Date(date), timezone);
  return `${p.year}-${p.month}-${p.day}`;
}

function timeOf(date, timezone) {
  const p = localParts(new Date(date), timezone);
  return `${p.hour}:${p.minute}`;
}

/** First instant of a day. Searched for, since a day needn't start at 00:00 when clocks change. */
function startOfDay(day, timezone) {
  const utcMidnight = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || isNaN(utcMidnight)) throw new Error(`Not a YYYY-MM-DD day: ${day}`);
  let before = utcMidnight - 15 * HOUR_MS; // UTC+14 is the furthest ahead
  let after = utcMidnight + 13 * HOUR_MS;  // UTC-12 is the furthest behind
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (dayOf(middle, timezone) < day) before = middle; else after = middle;
  }
  return new Date(after);
}

/** The instants a day covers, `end` excluded. 23 or 25 hours long when clocks change. */
function dayWindow(day, timezone) {
  const start = startOfDay(day, timezone);
  return { start, end: startOfDay(addDays(day, 1), timezone) };
}

function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * 24 * HOUR_MS).toISOString().slice(0, 10);
}

// ------------------------------------------------- what counts, and once

const subjectOf = title => [...String(title || '').split('\n')[0].replace(/\s+/g, ' ').trim()]
  .slice(0, MAX_SUBJECT_CHARS).join('').trim();
const repoKey = repo => repo.toLowerCase(); // GitHub repo names ignore case
const pullRequestKey = (repo, number) => `${repoKey(repo)}#${number}`;

/** What makes an item the same item wherever it is listed (tally_items.item_key). */
function itemKey(item) {
  return item.kind === 'commit' ? `commit ${item.ref}` : `issue ${repoKey(item.repo)}#${item.ref}`;
}

function parseItem(item) {
  const at = new Date(item.at);
  if (!item.at || isNaN(at)) throw new Error(`Activity item ${item.repo} ${item.ref} has no valid date`);
  if (!(item.kind in DEFAULT_MINUTES)) throw new Error(`Unknown activity kind: ${item.kind}`);
  return { ...item, at, title: subjectOf(item.title) };
}

// By time; ties by repo and ref, so the order the items arrive in never matters.
function compareItems(a, b) {
  const x = `${repoKey(a.repo)} ${a.ref}`;
  const y = `${repoKey(b.repo)} ${b.ref}`;
  return a.at - b.at || (x < y ? -1 : x > y ? 1 : 0);
}

/**
 * Items that count, oldest first (rules 1 to 3).
 *
 * @param {object[]} items
 * @param {object} [options]
 * @param {boolean} [options.countPullRequestCommits] default true; false: default branch only
 * @param {object[]} [options.counted] items counted on earlier runs. They are not
 *   returned, and whatever repeats them isn't either.
 * @param {Iterable<string>} [options.countedPullRequests] 'owner/name#N' of PRs whose
 *   commits were counted on an earlier run. A squash commit can land weeks later,
 *   when those commits are no longer in `items`.
 */
function countableItems(items, { countPullRequestCommits = true, counted = [], countedPullRequests = [] } = {}) {
  const fromPullRequest = i => i.pullRequest !== undefined && i.pullRequest !== null;
  const before = counted.map(parseItem).sort(compareItems);
  const all = items.map(parseItem)
    .filter(i => countPullRequestCommits || !fromPullRequest(i))
    .sort(compareItems);

  // Rules 1 and 2. A rebase (or a force-pushed PR) makes new SHAs but keeps the
  // subject and the author date. PR commits go first: a commit that is in a PR
  // and on the default branch is the PR's own commit, never its squash commit.
  const sameChange = i => `${repoKey(i.repo)} ${i.at.getTime()} ${i.title}`;
  const seen = new Set(before.flatMap(i => (i.kind === 'commit' ? [itemKey(i), sameChange(i)] : [itemKey(i)])));
  const pullRequests = new Set(countPullRequestCommits ? [...countedPullRequests].map(k => k.toLowerCase()) : []);
  for (const i of all.filter(fromPullRequest)) pullRequests.add(pullRequestKey(i.repo, i.pullRequest));
  const kept = [];
  for (const item of [...all.filter(fromPullRequest), ...all.filter(i => !fromPullRequest(i))]) {
    if (seen.has(itemKey(item))) continue;
    if (item.kind === 'commit') {
      if (seen.has(sameChange(item))) continue;
      const squashOf = !fromPullRequest(item) && item.title.match(/\(#(\d+)\)$/);
      if (squashOf && pullRequests.has(pullRequestKey(item.repo, squashOf[1]))) continue;
      seen.add(sameChange(item));
    }
    seen.add(itemKey(item));
    kept.push(item);
  }

  // Rule 3. Each commit stands for at most one copy per other repo, so two separate
  // commits called "wip" in the other repo aren't both taken for copies of one.
  const originals = new Map(); // subject → [{ item, copiedTo }]
  const addOriginal = item => originals.set(item.title,
    [...(originals.get(item.title) || []), { item, copiedTo: new Set() }]);
  before.filter(i => i.kind === 'commit').forEach(addOriginal);
  return kept.sort(compareItems).filter(item => {
    if (item.kind !== 'commit' || !item.title) return true;
    const repo = repoKey(item.repo);
    const original = (originals.get(item.title) || []).find(o => repoKey(o.item.repo) !== repo
      && !o.copiedTo.has(repo) && Math.abs(item.at - o.item.at) <= CROSS_REPO_WINDOW_MS);
    if (original) { original.copiedTo.add(repo); return false; }
    addOriginal(item);
    return true;
  });
}

// ---------------------------------------------------------------- time

/**
 * Adds `minutes` to one day's items (rule 5), oldest first. Whole minutes, so
 * the lines of a report add up to its total.
 *
 * `counted` are items of the same day already credited (with their `minutes`).
 * Items found late then get only what they add: if a 9:00 commit was credited
 * 35 minutes and one from 9:10 turns up, the day is worth 45, so it gets 10.
 */
function creditMinutes(items, { minutesPerCommit = DEFAULT_MINUTES.commit, minutesPerIssue = DEFAULT_MINUTES.issue, counted = [] } = {}) {
  const before = new Set(counted);
  const sorted = [...items, ...counted].sort(compareItems);
  const credited = [];
  let overpaid = 0; // minutes a counted item got that now belong to the items after it
  sorted.forEach((item, i) => {
    const full = item.kind === 'commit' ? minutesPerCommit : minutesPerIssue;
    const next = sorted[i + 1];
    const gap = next ? Math.round((next.at - item.at) / 60000) : Infinity;
    const worth = Math.min(full, Math.max(gap, MIN_CREDIT_MINUTES));
    if (before.has(item)) {
      overpaid = Math.max(0, item.minutes - worth);
    } else {
      credited.push({ ...item, minutes: Math.max(0, worth - overpaid) });
      overpaid = Math.max(0, overpaid - worth);
    }
  });
  return credited;
}

/**
 * One member's activity → the finished days that have any, oldest first.
 *
 * Pass activity from at least 10 minutes before the first day wanted, so a copy
 * made just after midnight is recognised (rule 3), and use `startDate` to leave
 * the extra out of the result.
 *
 * @param {object[]} items
 * @param {object} options countableItems() and creditMinutes() options, plus:
 * @param {string} options.timezone IANA name
 * @param {Date|string|number} options.now
 * @param {string} [options.startDate] YYYY-MM-DD: nothing before it is credited
 * @returns {{day: string, minutes: number, items: object[]}[]}
 */
function tallyDays(items, { timezone, now, startDate, ...options }) {
  if (!timezone) throw new Error('timezone is required');
  const today = dayOf(now, timezone);
  const counted = (options.counted || []).map(parseItem);
  const days = new Map();
  for (const item of countableItems(items, options)) {
    const day = dayOf(item.at, timezone);
    if (day >= today || (startDate && day < startDate)) continue;
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(item);
  }
  return [...days].sort(([a], [b]) => (a < b ? -1 : 1)).map(([day, dayItems]) => {
    const credited = creditMinutes(dayItems, { ...options, counted: counted.filter(i => dayOf(i.at, timezone) === day) });
    return { day, minutes: credited.reduce((sum, i) => sum + i.minutes, 0), items: credited };
  });
}

/**
 * What one member's next reports are, given what was counted and reported before.
 *
 * A day is reported once. Work from a day already reported (pushed late) goes
 * into the next report, yesterday's. If that has been sent too, it waits: the
 * caller stores it without a report and passes it in `waiting` next time.
 *
 * @param {object[]} items fetched activity; what was counted before may be in it
 * @param {object} options tallyDays() options, plus:
 * @param {Set<string>} [options.reportedDays] days this member has a report for
 * @param {object[]} [options.waiting] those of `counted` that are in no report yet
 * @returns {{reports: {day: string, minutes: number, items: object[]}[], waiting: object[]}}
 *   `waiting`: new and old items that still have to wait.
 */
function planReports(items, { reportedDays = new Set(), waiting = [], ...options }) {
  const days = tallyDays(items, options);
  const reports = days.filter(d => !reportedDays.has(d.day));
  const late = [...waiting, ...days.filter(d => reportedDays.has(d.day)).flatMap(d => d.items)];
  const yesterday = addDays(dayOf(options.now, options.timezone), -1);
  if (!late.length || reportedDays.has(yesterday)) return { reports, waiting: late };

  const own = reports.find(d => d.day === yesterday);
  const lateMinutes = late.reduce((sum, i) => sum + i.minutes, 0);
  if (!own && !lateMinutes) return { reports, waiting: late }; // nothing to credit yet
  const next = { day: yesterday, minutes: (own ? own.minutes : 0) + lateMinutes, items: [...late, ...(own ? own.items : [])] };
  return { reports: [...reports.filter(d => d !== own), next], waiting: [] };
}

// -------------------------------------------------------------- report

/** A commit subject is anyone's text: show it as typed, never as Markdown or HTML. */
function plainText(text) {
  const chars = [...text];
  const short = chars.length > MAX_TITLE_CHARS ? `${chars.slice(0, MAX_TITLE_CHARS - 1).join('')}…` : text;
  return short.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/[\\`*_{}[\]()#+!|~>]/g, '\\$&');
}

function duration(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [h && `${h} h`, (m || !h) && `${m} min`].filter(Boolean).join(' ');
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The report for one day of tallyDays() or planReports(). Items from an earlier
 * day are shown with their own date.
 *
 * @param {{day: string, minutes: number, items: object[]}} tally
 * @param {object} options
 * @param {string} options.timezone
 * @param {number} [options.hourlyRate] without one the report has no amount, so
 *   it is submitted for an admin to value
 * @param {string} [options.currency] the instance's base currency
 * @returns {{title: string, content: string, date: string, amount: number|undefined}}
 */
function buildReport({ day, minutes, items }, { timezone, hourlyRate, currency = 'USD' }) {
  const commits = items.filter(i => i.kind === 'commit');
  const issues = items.filter(i => i.kind === 'issue');
  const amount = hourlyRate > 0 ? Math.round(minutes * hourlyRate / 60 * 100) / 100 : undefined;

  const repos = new Map(); // key → { name, commits, issues, minutes }
  for (const i of items) {
    const key = repoKey(i.repo);
    if (!repos.has(key)) repos.set(key, { name: i.repo, commits: 0, issues: 0, minutes: 0 });
    const repo = repos.get(key);
    repo[`${i.kind}s`]++;
    repo.minutes += i.minutes;
  }
  const counts = r => [r.commits && plural(r.commits, 'commit'), r.issues && plural(r.issues, 'issue')].filter(Boolean).join(', ');

  const lines = [
    `**Time:** ${duration(minutes)} (${plural(commits.length, 'commit')}, ${plural(issues.length, 'issue')})`,
    '',
    amount === undefined
      ? '**Value:** no hourly rate is set, so an admin sets the value'
      : `**Value:** ${duration(minutes)} at ${hourlyRate} ${currency}/h = ${amount.toFixed(2)} ${currency}`,
    '', '**Repositories**', '',
    ...[...repos.values()].sort((a, b) => (repoKey(a.name) < repoKey(b.name) ? -1 : 1))
      .map(r => `- ${plainText(r.name)}: ${counts(r)}, ${duration(r.minutes)}`)
  ];
  const section = (heading, list, max, link) => {
    if (!list.length) return;
    lines.push('', `**${heading}** (times in ${plainText(timezone)})`, '');
    for (const i of list.slice(0, max)) {
      const itemDay = dayOf(i.at, timezone);
      const late = itemDay !== day;
      lines.push(`- ${late ? `${itemDay} ` : ''}${timeOf(i.at, timezone)} ${link(i)} ${plainText(i.title) || '(no title)'} — ${duration(i.minutes)}${late ? ' (added late)' : ''}`);
    }
    if (list.length > max) lines.push(`- …and ${list.length - max} more, included in the time above`);
  };
  const name = i => plainText(i.repo.split('/').pop());
  section('Commits', commits, MAX_COMMITS_LISTED,
    i => `[${name(i)}@${i.ref.slice(0, 7)}](https://github.com/${i.repo}/commit/${i.ref})`);
  section('Issues created', issues, MAX_ISSUES_LISTED,
    i => `[${name(i)}\\#${i.ref}](https://github.com/${i.repo}/issues/${i.ref})`);

  return { title: `GitHub work ${day}`, content: lines.join('\n'), date: day, amount };
}

module.exports = {
  dayOf, dayWindow, addDays, itemKey, pullRequestKey, countableItems, creditMinutes, tallyDays, planReports, buildReport,
  DEFAULT_MINUTES, MIN_CREDIT_MINUTES, CROSS_REPO_WINDOW_MS
};
