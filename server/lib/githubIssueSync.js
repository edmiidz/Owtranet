/**
 * Mirror the issues and pull requests of the repos in GITHUB_SYNC_REPOS into
 * `github_issues`, which feeds search (server/lib/githubIssueSearch.js) and the
 * "assigned issues" list on profiles.
 *
 * One row per (repo, number): #42 of two repos is two rows. A repo with no rows
 * yet is fetched in full (first run, a newly added repo, or after
 * add_github_issue_repo_key.sql emptied the table); after that only what changed
 * since the newest stored update, less an hour of overlap. Repos taken out of
 * GITHUB_SYNC_REPOS are removed, so they drop out of search too.
 */

/** GITHUB_SYNC_REPOS="owner/repo,owner/other" (falls back to GITHUB_ORG/GITHUB_REPO). */
function githubSyncRepos(env = process.env) {
  return (env.GITHUB_SYNC_REPOS ||
    (env.GITHUB_ORG && env.GITHUB_REPO ? `${env.GITHUB_ORG}/${env.GITHUB_REPO}` : ''))
    .split(',').map(s => s.trim()).filter(s => /^[\w.-]+\/[\w.-]+$/.test(s));
}

const toMysqlDate = iso => new Date(iso).toISOString().slice(0, 19).replace('T', ' ');

/** The github_issues row values for one item of GitHub's issue list. */
function issueRow(issue, repoName) {
  return [
    issue.number,
    issue.title,
    issue.state,
    issue.pull_request ? 1 : 0,
    issue.assignee?.login || null,
    JSON.stringify(issue.labels || []),
    issue.html_url,
    toMysqlDate(issue.created_at),
    toMysqlDate(issue.updated_at),
    repoName,
  ];
}

const UPSERT = `INSERT INTO github_issues
  (issue_number, title, state, is_pull_request, assignee_github_username, labels, html_url, created_at, updated_at, repo_name)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON DUPLICATE KEY UPDATE
  title = VALUES(title),
  state = VALUES(state),
  is_pull_request = VALUES(is_pull_request),
  assignee_github_username = VALUES(assignee_github_username),
  labels = VALUES(labels),
  html_url = VALUES(html_url),
  updated_at = VALUES(updated_at),
  synced_at = NOW()`;

let running = false;

/**
 * @param {import('mysql2/promise').Pool} db
 * @param {import('@octokit/rest').Octokit} octokit
 * @param {{repos?: string[], log?: Console}} [opts]
 * @returns {Promise<{repos: number, issues: number, skipped?: boolean}>}
 */
async function syncGithubIssues(db, octokit, { repos = githubSyncRepos(), log = console } = {}) {
  if (running) {
    log.log('GitHub sync already running, skipping this round');
    return { repos: 0, issues: 0, skipped: true };
  }
  running = true;
  let total = 0;
  try {
    log.log(`Starting GitHub sync of ${repos.length} repositories...`);

    if (repos.length > 0) {
      const [removed] = await db.query('DELETE FROM github_issues WHERE repo_name NOT IN (?)', [repos]);
      if (removed.affectedRows) {
        log.log(`Removed ${removed.affectedRows} issues of repos no longer in GITHUB_SYNC_REPOS`);
      }
    }

    for (const repoName of repos) {
      const [owner, repo] = repoName.split('/');
      try {
        const [[stored]] = await db.execute(
          `SELECT COUNT(*) AS n,
                  DATE_FORMAT(MAX(updated_at) - INTERVAL 1 HOUR, '%Y-%m-%dT%H:%i:%sZ') AS since
             FROM github_issues WHERE repo_name = ?`,
          [repoName]
        );
        const params = { owner, repo, state: 'all', sort: 'updated', direction: 'desc', per_page: 100 };
        const full = !Number(stored.n);
        if (!full && stored.since) params.since = stored.since;

        const issues = await octokit.paginate(octokit.issues.listForRepo, params);
        log.log(`${repoName}: ${issues.length} issues ${full ? '(full sync)' : `updated since ${params.since}`}`);

        for (const issue of issues) {
          await db.execute(UPSERT, issueRow(issue, repoName));
        }
        total += issues.length;
      } catch (err) {
        log.error(`Failed to sync ${repoName}:`, err.message);
        // Carry on with the other repos.
      }
    }

    log.log(`GitHub sync completed: ${total} issues processed across ${repos.length} repositories`);
    return { repos: repos.length, issues: total };
  } finally {
    running = false;
  }
}

module.exports = { githubSyncRepos, issueRow, syncGithubIssues };
