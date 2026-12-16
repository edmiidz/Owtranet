#!/usr/bin/env node
/**
 * Tally: members' GitHub commits and issues → one work report per member and
 * day in the Contribution Tracker. Settings and rules: README "Tally".
 *
 * One pass per start; PM2 starts it every few hours (owtranet-tally).
 *
 * Usage:
 *   node server/cron/tally.js                      # dry run: print the reports, write nothing
 *   node server/cron/tally.js --apply              # submit them; needs TALLY_ENABLED=true
 *   --member=<id|GitHub username>                  # only this member
 *   --since=YYYY-MM-DD                             # look back further than the usual 3 days
 *
 * Exit code 1 if anything failed; the next run picks it up.
 */
const path = require('path');
const mysql = require('mysql2/promise');
const { Octokit } = require('@octokit/rest');
const { runTally } = require('../lib/tallyRun');
const { DEFAULT_MINUTES } = require('../lib/tally');
const { markdownToHtml, generateSlug } = require('../lib/markdown');

/** Command line → options. Throws on anything unknown: a mistyped flag must not submit more than meant. */
function parseArgs(args) {
  const options = { apply: false };
  for (const arg of args) {
    const value = arg.match(/^--(member|since)=(.+)$/);
    if (value) options[value[1]] = value[2];
    else if (arg === '--apply') options.apply = true;
    else if (arg !== '--dry-run') throw new Error(`Unknown option: ${arg}`);
  }
  if (options.apply && args.includes('--dry-run')) throw new Error('Use --apply or --dry-run, not both');
  return options;
}

/** TALLY_* settings → runTally() config. Throws one error naming every problem. */
function tallyConfig(env) {
  const problems = [];
  const text = name => (env[name] || '').trim();
  const number = (name, fallback, min) => {
    if (!text(name)) return fallback;
    const n = Number(text(name));
    if (!Number.isFinite(n) || n < min) problems.push(`${name} must be a number of at least ${min}`);
    return n;
  };

  const repos = [...new Set(text('TALLY_REPOS').split(',').map(r => r.trim()).filter(Boolean))];
  if (!repos.length) problems.push('TALLY_REPOS is empty');
  for (const repo of repos) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) problems.push(`TALLY_REPOS: "${repo}" is not owner/repo`);
  }
  const startDate = text('TALLY_START_DATE');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || isNaN(Date.parse(startDate))) {
    problems.push('TALLY_START_DATE must be a day (YYYY-MM-DD)');
  }
  const timezone = text('TALLY_TIMEZONE') || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch {
    problems.push(`TALLY_TIMEZONE: unknown time zone "${timezone}"`);
  }
  const config = {
    repos, startDate, timezone,
    hourlyRate: number('TALLY_HOURLY_RATE', undefined, 0),
    minutesPerCommit: Math.round(number('TALLY_MINUTES_PER_COMMIT', DEFAULT_MINUTES.commit, 1)),
    minutesPerIssue: Math.round(number('TALLY_MINUTES_PER_ISSUE', DEFAULT_MINUTES.issue, 1))
  };
  if (problems.length) throw new Error(`Tally settings in .env:\n  - ${problems.join('\n  - ')}`);
  return config;
}

/**
 * Dry-run output: per report one tab-separated line (day, member id, GitHub
 * username, minutes, amount or "-"), then its text indented. Ordered by day and
 * member, so two outputs can be compared; `grep -P '^\d'` keeps just the lines.
 */
function formatReports(reports) {
  return [...reports]
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.userId - b.userId))
    .map(r => [
      [r.date, r.userId, r.login, r.minutes, r.amount === undefined ? '-' : r.amount.toFixed(2)].join('\t'),
      ...r.content.split('\n').map(line => `    ${line}`.trimEnd())
    ].join('\n'))
    .join('\n\n');
}

async function main(args, env) {
  const { apply, member, since } = parseArgs(args);
  if (apply && env.TALLY_ENABLED !== 'true') {
    console.log('Tally is off (TALLY_ENABLED is not "true"): nothing to do.');
    return;
  }
  const config = tallyConfig(env);
  const db = mysql.createPool({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT) || 3306,
    user: env.DB_USER || 'intranet_user',
    password: env.DB_PASSWORD,
    database: env.DB_NAME || 'owtranet',
    connectionLimit: 3 // runTally needs at least 2
  });
  try {
    const result = await runTally({
      db,
      octokit: new Octokit({ auth: env.TALLY_GITHUB_TOKEN || env.GITHUB_TOKEN || undefined }),
      deps: { markdownToHtml, slugify: generateSlug, baseCurrency: (env.BASE_CURRENCY || 'USD').toUpperCase() },
      config, member, since, dryRun: !apply
    });
    if (apply) {
      if (!result.skipped) console.log(`Tally: ${result.submitted} report(s) submitted, ${result.failed} failed`);
      if (result.failed) process.exitCode = 1;
    } else {
      if (result.reports.length) console.log(`${formatReports(result.reports)}\n`);
      console.log(`Dry run: ${result.reports.length} report(s), nothing was submitted.`);
    }
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '../../.env') });
  main(process.argv.slice(2), process.env).catch(error => {
    console.error(`Tally failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, tallyConfig, formatReports };
