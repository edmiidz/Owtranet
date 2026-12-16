const test = require('node:test');
const assert = require('node:assert');
const { parseArgs, tallyConfig, formatReports } = require('../server/cron/tally');

const ENV = { TALLY_REPOS: 'acme/web, acme/api,', TALLY_START_DATE: '2026-12-01' };

test('a run is a dry run unless --apply is given, and unknown options are refused', () => {
  assert.deepStrictEqual(parseArgs([]), { apply: false });
  assert.deepStrictEqual(parseArgs(['--dry-run']), { apply: false });
  assert.deepStrictEqual(parseArgs(['--apply', '--member=octocat', '--since=2026-12-01']),
    { apply: true, member: 'octocat', since: '2026-12-01' });
  for (const bad of [['--member'], ['--member='], ['--aply'], ['octocat']]) {
    assert.throws(() => parseArgs(bad), /Unknown option/);
  }
  assert.throws(() => parseArgs(['--apply', '--dry-run']), /not both/);
});

test('settings: defaults and values', () => {
  assert.deepStrictEqual(tallyConfig(ENV), {
    repos: ['acme/web', 'acme/api'], startDate: '2026-12-01', timezone: 'UTC',
    hourlyRate: undefined, minutesPerCommit: 35, minutesPerIssue: 20
  });
  const set = tallyConfig({ ...ENV, TALLY_TIMEZONE: 'America/Toronto', TALLY_HOURLY_RATE: '62.5', TALLY_MINUTES_PER_COMMIT: '30' });
  assert.deepStrictEqual([set.timezone, set.hourlyRate, set.minutesPerCommit], ['America/Toronto', 62.5, 30]);
});

test('settings: every problem is named at once', () => {
  assert.throws(() => tallyConfig({
    TALLY_REPOS: 'acme', TALLY_START_DATE: 'soon', TALLY_TIMEZONE: 'Mars/Base', TALLY_HOURLY_RATE: '$60', TALLY_MINUTES_PER_ISSUE: '0'
  }), error => ['"acme"', 'TALLY_START_DATE', 'Mars/Base', 'TALLY_HOURLY_RATE', 'TALLY_MINUTES_PER_ISSUE'].every(p => error.message.includes(p)));
  assert.throws(() => tallyConfig({}), /TALLY_REPOS is empty/);
});

test('dry-run format', () => {
  const report = (date, userId, amount) => ({ date, userId, login: `dev${userId}`, minutes: 35, amount, content: 'Line 1\n\nLine 2' });
  assert.strictEqual(formatReports([report('2026-12-02', 3, 35), report('2026-12-01', 12), report('2026-12-01', 4, 35.5)]), [
    '2026-12-01\t4\tdev4\t35\t35.50', '    Line 1', '', '    Line 2', '',
    '2026-12-01\t12\tdev12\t35\t-', '    Line 1', '', '    Line 2', '',
    '2026-12-02\t3\tdev3\t35\t35.00', '    Line 1', '', '    Line 2'
  ].join('\n'));
});
