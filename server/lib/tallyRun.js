/**
 * One run of Tally: read GitHub, work out each member's reports, submit them.
 * server/lib/tally.js has the counting rules.
 *
 * Nothing may be credited twice or lost, whatever fails and whenever:
 *   1. If any repo can't be read, the run stops before counting anything. The
 *      next run starts from the last day that was read in full.
 *   2. A member's items and reports are saved (tally_items, tally_reports) in
 *      one transaction BEFORE the reports are submitted. An item has one row
 *      for good, so it is counted once.
 *   3. A saved report that isn't marked submitted is submitted by the next run,
 *      rebuilt from its saved items, under the same external_id. If the first
 *      attempt did get through, that returns it instead of creating another.
 *
 * Each run also looks back RESCAN_DAYS for commits pushed late.
 */
const { fetchActivity } = require('./tallyGithub');
const { submitDeliverable, SYSTEM_USER_ID } = require('./deliverables');
const {
  dayOf, dayWindow, addDays, itemKey, pullRequestKey, planReports, buildReport, CROSS_REPO_WINDOW_MS
} = require('./tally');

const RESCAN_DAYS = 3;
const PROGRESS_KEY = 'tally_read_through'; // system_settings: last day read in full

const maxDay = (a, b) => (a > b ? a : b);
const minDay = (a, b) => (a < b ? a : b);
const toMysqlUtc = date => date.toISOString().slice(0, 19).replace('T', ' ');

/** Active members by GitHub login (lower case). */
async function loadMembers(db, log) {
  const [rows] = await db.query(
    `SELECT id, github_username FROM users
      WHERE role IN ('user', 'moderator', 'admin') AND account_type = 'human'
        AND TRIM(COALESCE(github_username, '')) != ''
      ORDER BY id`
  );
  const members = new Map();
  for (const { id, github_username } of rows) {
    const login = github_username.trim().replace(/^@/, '').toLowerCase();
    if (members.has(login)) {
      log.error(`Tally: members ${members.get(login)} and ${id} have the same GitHub username; crediting member ${members.get(login)}`);
    } else {
      members.set(login, id);
    }
  }
  return members;
}

/** A member's id, from an id or GitHub username. */
function findMember(members, member) {
  const wanted = String(member).trim().replace(/^@/, '').toLowerCase();
  for (const [login, id] of members) {
    if (login === wanted || String(id) === wanted) return id;
  }
  throw new Error(`No active member with a GitHub username matches "${member}"`);
}

// Dates go in and out as UTC text, so the pool's time zone setting can't shift them.
const ITEM_COLUMNS = `id, user_id AS userId, report_id AS reportId, kind, repo, ref, pull_request AS pullRequest,
  title, minutes, DATE_FORMAT(occurred_at, '%Y-%m-%dT%H:%i:%sZ') AS at`;

/** Saves one member's new items and reports, all or nothing. */
async function savePlan(db, userId, { reports, waiting }) {
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const saveItem = async (item, reportId) => {
      if (item.id) { // saved by an earlier run, waiting for a report
        await connection.execute('UPDATE tally_items SET report_id = ? WHERE id = ?', [reportId, item.id]);
        return;
      }
      await connection.execute(
        `INSERT INTO tally_items (user_id, report_id, item_key, kind, repo, ref, pull_request, title, occurred_at, minutes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [userId, reportId, itemKey(item), item.kind, item.repo, item.ref, item.pullRequest ?? null,
          item.title, toMysqlUtc(item.at), item.minutes]
      );
    };
    for (const report of reports) {
      const [result] = await connection.execute(
        'INSERT INTO tally_reports (user_id, day, minutes) VALUES (?, ?, ?)', [userId, report.day, report.minutes]);
      for (const item of report.items) await saveItem(item, result.insertId);
    }
    for (const item of waiting) await saveItem(item, null);
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

/** Submits every saved report not yet marked submitted. One failing doesn't stop the rest. */
async function submitSaved(db, deps, config, log) {
  const [reports] = await db.query(
    `SELECT id, user_id AS userId, minutes, DATE_FORMAT(day, '%Y-%m-%d') AS day
       FROM tally_reports WHERE submitted_at IS NULL ORDER BY day, user_id`
  );
  const outcome = { submitted: 0, failed: 0 };
  for (const { id, userId, day, minutes } of reports) {
    try {
      const [items] = await db.execute(
        `SELECT ${ITEM_COLUMNS} FROM tally_items WHERE report_id = ? ORDER BY occurred_at, id`, [id]);
      const report = buildReport(
        { day, minutes, items: items.map(i => ({ ...i, at: new Date(i.at) })) },
        { timezone: config.timezone, hourlyRate: config.hourlyRate, currency: deps.baseCurrency }
      );
      const { deliverable } = await submitDeliverable({ db, ...deps }, {
        ...report,
        nomineeUserId: userId,
        category: 'contribution',
        investmentCategory: 'sweat_equity',
        tags: ['tally'],
        externalId: `tally:${userId}:${day}`,
        externalIdOwner: SYSTEM_USER_ID
      });
      await db.execute('UPDATE tally_reports SET deliverable_id = ?, submitted_at = UTC_TIMESTAMP() WHERE id = ?',
        [deliverable.id, id]);
      outcome.submitted++;
    } catch (error) {
      outcome.failed++;
      log.error(`Tally: report of member ${userId} for ${day} not submitted, will retry next run:`, error.message);
    }
  }
  return outcome;
}

async function planAll({ db, octokit, config, now, log, member, since: rescanFrom }) {
  const { repos, timezone, startDate, minutesPerCommit, minutesPerIssue } = config;
  const today = dayOf(now, timezone);
  const yesterday = addDays(today, -1);
  if ((rescanFrom || startDate) > yesterday) return { plans: [], yesterday: null };

  const [[progress]] = await db.execute('SELECT setting_value AS day FROM system_settings WHERE setting_key = ?', [PROGRESS_KEY]);
  const firstDay = rescanFrom || (progress
    ? maxDay(startDate, minDay(addDays(progress.day, 1), addDays(today, -RESCAN_DAYS)))
    : startDate);
  // A little earlier, to recognise copies of a commit made just before midnight
  const since = new Date(dayWindow(firstDay, timezone).start - CROSS_REPO_WINDOW_MS);

  const members = await loadMembers(db, log);
  const only = member === undefined ? null : findMember(members, member);
  const activity = (await fetchActivity(octokit, repos, since)).filter(i => members.has(i.login));
  const fetched = activity.filter(i => new Date(i.at) >= since && dayOf(i.at, timezone) < today);

  const [stored] = await db.execute(
    `SELECT ${ITEM_COLUMNS} FROM tally_items WHERE occurred_at >= ? OR report_id IS NULL`, [toMysqlUtc(since)]);
  const owner = new Map(stored.map(i => [itemKey(i), i.userId]));

  // PRs whose commits count for anyone: their squash commit counts for no one,
  // even if it carries another member's name. Nor does that of a PR with commits
  // from before the start date: another counter may have credited those.
  const [storedPulls] = await db.query('SELECT DISTINCT repo, pull_request AS number FROM tally_items WHERE pull_request IS NOT NULL');
  const countedPullRequests = [
    ...storedPulls.map(p => pullRequestKey(p.repo, p.number)),
    ...fetched.filter(i => i.pullRequest && dayOf(i.at, timezone) >= firstDay).map(i => pullRequestKey(i.repo, i.pullRequest)),
    ...activity.filter(i => i.pullRequest && dayOf(i.at, timezone) < startDate).map(i => pullRequestKey(i.repo, i.pullRequest))
  ];
  const [reportRows] = await db.query("SELECT user_id AS userId, DATE_FORMAT(day, '%Y-%m-%d') AS day FROM tally_reports");

  const plans = [];
  for (const [login, userId] of members) {
    if (only && userId !== only) continue;
    const counted = stored.filter(i => i.userId === userId);
    const plan = planReports(
      // An item counted for someone else stays theirs if a GitHub username changes hands
      fetched.filter(i => i.login === login && (owner.get(itemKey(i)) ?? userId) === userId),
      {
        timezone, now, minutesPerCommit, minutesPerIssue, startDate: firstDay, countedPullRequests, counted,
        waiting: counted.filter(i => i.reportId === null).map(i => ({ ...i, at: new Date(i.at) })),
        reportedDays: new Set(reportRows.filter(r => r.userId === userId).map(r => r.day))
      }
    );
    if (plan.reports.length || plan.waiting.length) plans.push({ userId, login, ...plan });
  }
  // Progress stands for every member and every day up to it, so a partial run can't move it
  return { plans, yesterday: only || rescanFrom ? null : yesterday };
}

/**
 * @param {object} o
 * @param {import('mysql2/promise').Pool} o.db at least 2 connections: one holds the lock
 * @param {import('@octokit/rest').Octokit} o.octokit
 * @param {{markdownToHtml: Function, slugify: Function, baseCurrency: string}} o.deps see submitDeliverable()
 * @param {object} o.config
 * @param {string[]} o.config.repos 'owner/name'
 * @param {string} o.config.timezone IANA name
 * @param {string} o.config.startDate YYYY-MM-DD: nothing before it is credited. Required,
 *   so switching on Tally never credits old work by surprise.
 * @param {number} [o.config.hourlyRate] base currency; without it an admin values each report
 * @param {number} [o.config.minutesPerCommit]
 * @param {number} [o.config.minutesPerIssue]
 * @param {Date} [o.now]
 * @param {boolean} [o.dryRun] write and submit nothing, return the reports
 * @param {string|number} [o.member] id or GitHub username: work out only this member's reports
 * @param {string} [o.since] YYYY-MM-DD: look back this far for work not counted yet
 * @returns {Promise<{submitted: number, failed: number, skipped?: boolean, reports?: object[]}>}
 */
async function runTally({ db, octokit, deps, config, now = new Date(), dryRun = false, member, since, log = console }) {
  if (!config.repos?.length) throw new Error('Tally needs at least one repo');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(config.startDate || '')) throw new Error('Tally needs a start date (YYYY-MM-DD)');
  if (since !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error('since must be a day (YYYY-MM-DD)');
  if (since < config.startDate) throw new Error(`since can't be before the start date (${config.startDate}): nothing before it is credited`);
  const planning = { db, octokit, config, now, log, member, since };

  if (dryRun) {
    const { plans } = await planAll(planning);
    return {
      submitted: 0,
      failed: 0,
      reports: plans.flatMap(p => p.reports.map(r => ({
        userId: p.userId, login: p.login, minutes: r.minutes,
        ...buildReport(r, { timezone: config.timezone, hourlyRate: config.hourlyRate, currency: deps.baseCurrency })
      })))
    };
  }

  // One run at a time per database; MySQL frees the lock if the process dies.
  const lock = await db.getConnection();
  try {
    const [[{ locked }]] = await lock.query("SELECT GET_LOCK(CONCAT(LEFT(DATABASE(), 50), '.tally'), 0) AS locked");
    if (!locked) {
      log.log('Tally is already running, skipping this run');
      return { submitted: 0, failed: 0, skipped: true };
    }
    let planError;
    try {
      const { plans, yesterday } = await planAll(planning);
      for (const { userId, ...plan } of plans) await savePlan(db, userId, plan);
      if (yesterday) {
        await db.execute(
          `INSERT INTO system_settings (setting_key, setting_value, description)
           VALUES (?, ?, 'Tally: last day whose GitHub activity was read in full')
           ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
          [PROGRESS_KEY, yesterday]
        );
      }
    } catch (error) {
      planError = error;
    }
    // Also when GitHub is down: reports saved earlier don't depend on it
    const outcome = await submitSaved(db, deps, config, log);
    if (planError) throw planError;
    return outcome;
  } finally {
    await lock.query("SELECT RELEASE_LOCK(CONCAT(LEFT(DATABASE(), 50), '.tally'))").catch(() => {});
    lock.release();
  }
}

module.exports = { runTally, RESCAN_DAYS };
