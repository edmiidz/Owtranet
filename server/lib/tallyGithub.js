/**
 * Reads the GitHub activity Tally counts (server/lib/tally.js has the rules):
 * commits on the default branch, commits on pull requests, and issues created.
 *
 * Each repo is read once for all members; `login` (lower case) says whose item
 * it is. A commit whose email isn't linked to a GitHub account has no login
 * and is left out.
 *
 * Any error is thrown, so the caller never takes a half-read period for a
 * quiet one. The exceptions are a repo with no commits yet (409) and one with
 * issues turned off (410).
 */

const unless = status => error => {
  if (error.status === status) return [];
  throw error;
};

function commitItem(repo, c, pullRequest) {
  return {
    kind: 'commit', repo, ref: c.sha, title: c.commit.message,
    at: c.commit.author.date, // when it was written; pushing or rebasing later doesn't change it
    login: c.author?.login?.toLowerCase(),
    ...(pullRequest ? { pullRequest } : {})
  };
}

async function fetchRepo(octokit, repoName, since) {
  const [owner, repo] = repoName.split('/');
  const base = { owner, repo, per_page: 100 };
  const sinceIso = since.toISOString();

  const commits = await octokit.paginate(octokit.repos.listCommits, { ...base, since: sinceIso }).catch(unless(409));

  // Newest update first, so stop at the first one untouched since then.
  const pulls = await octokit.paginate(
    octokit.pulls.list,
    { ...base, state: 'all', sort: 'updated', direction: 'desc' },
    (response, done) => {
      const recent = response.data.filter(p => new Date(p.updated_at) >= since);
      if (recent.length < response.data.length) done();
      return recent;
    }
  );
  const items = commits.map(c => commitItem(repoName, c));
  for (const pull of pulls) {
    // GitHub lists at most 250 commits of a pull request.
    const own = await octokit.paginate(octokit.pulls.listCommits, { ...base, pull_number: pull.number });
    items.push(...own.map(c => commitItem(repoName, c, pull.number)));
  }

  // GitHub's issue list includes pull requests, and `since` is the last update.
  const issues = await octokit.paginate(octokit.issues.listForRepo, { ...base, state: 'all', since: sinceIso }).catch(unless(410));
  items.push(...issues.filter(i => !i.pull_request).map(i => ({
    kind: 'issue', repo: repoName, ref: String(i.number), title: i.title, at: i.created_at,
    login: i.user?.login?.toLowerCase()
  })));

  return items.filter(i => i.login && (i.pullRequest || new Date(i.at) >= since));
}

/**
 * @param {import('@octokit/rest').Octokit} octokit
 * @param {string[]} repos 'owner/name'
 * @param {Date} since Commits of a pull request updated since then are returned
 *   whatever their date, so the caller can tell what its squash commit repeats.
 */
async function fetchActivity(octokit, repos, since) {
  const items = [];
  for (const repo of repos) {
    try {
      items.push(...await fetchRepo(octokit, repo, since));
    } catch (error) {
      throw new Error(`Could not read ${repo} from GitHub: ${error.message}`, { cause: error });
    }
  }
  return items;
}

module.exports = { fetchActivity };
