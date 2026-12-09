/**
 * Search over the synced GitHub issues and pull requests (`github_issues`,
 * filled by the GitHub sync in server.js from GITHUB_SYNC_REPOS).
 *
 * An issue number means nothing on its own: #42 can exist in every synced
 * repository. So a number query returns one result per repository that has
 * that number, never just the first one found, and a query can name the repo
 * to narrow it down:
 *
 *   42            #42 in every synced repo, plus titles containing "42"
 *   #42           same
 *   web#42        #42 in any synced repo whose name is "web"
 *   acme/web#42   #42 in acme/web only
 *   login bug     titles containing both words (any order)
 *
 * Pure: builds SQL + params, never touches the database, so it is unit-tested
 * without one (test/githubIssueSearch.test.js).
 */

// [owner/]repo#N, #N or N. A repo needs the "#", so "web42" is a word, not web#42.
const NUMBER_QUERY = /^(?:(?:([\w.-]+)\/)?([\w.-]+)#|#)?(\d{1,9})$/;

/**
 * Recognise an issue-number query.
 * @returns {{number: number, owner: string|null, repo: string|null} | null}
 */
function parseIssueQuery(q) {
  const m = String(q || '').trim().match(NUMBER_QUERY);
  if (!m) return null;
  const [, owner, repo, num] = m;
  return { number: Number(num), owner: owner || null, repo: repo || null };
}

const COLUMNS = `id, repo_name, issue_number, title, state, is_pull_request,
       assignee_github_username, labels, html_url, created_at, updated_at`;

const LIMIT = 20;

// LIKE wildcards in user input are literal characters here.
const escapeLike = s => s.replace(/[\\%_]/g, c => `\\${c}`);

/**
 * @param {string} q  the raw search box text ('' = most recently updated)
 * @returns {{sql: string, params: Array<string|number>}}
 */
function buildIssueSearch(q) {
  const text = String(q || '').trim();

  if (!text) {
    return {
      sql: `SELECT ${COLUMNS} FROM github_issues ORDER BY updated_at DESC LIMIT ${LIMIT}`,
      params: [],
    };
  }

  const parsed = parseIssueQuery(text);
  if (parsed) {
    const where = ['issue_number = ?'];
    const params = [parsed.number];
    if (parsed.owner) {
      where.push('repo_name = ?');
      params.push(`${parsed.owner}/${parsed.repo}`);
    } else if (parsed.repo) {
      where.push('repo_name LIKE ?');
      params.push(`%/${escapeLike(parsed.repo)}`);
    }
    // A bare number also finds titles that mention it ("Upgrade to v2026"),
    // ranked after the exact number matches.
    const titleClause = parsed.repo ? '' : ' OR title LIKE ?';
    if (!parsed.repo) params.push(`%${escapeLike(String(parsed.number))}%`);
    return {
      sql: `SELECT ${COLUMNS},
       CASE WHEN ${where.join(' AND ')} THEN 100 ELSE 1 END AS relevance_score
  FROM github_issues
 WHERE (${where.join(' AND ')})${titleClause}
 ORDER BY relevance_score DESC, repo_name ASC, updated_at DESC
 LIMIT ${LIMIT}`,
      // The CASE repeats the WHERE's number/repo condition, so its params go first.
      params: [...params.slice(0, where.length), ...params],
    };
  }

  // Words: every word must appear in the title or the repo name, any order.
  const words = text.split(/\s+/).filter(Boolean).slice(0, 8);
  const where = words.map(() => '(title LIKE ? OR repo_name LIKE ?)');
  const params = [];
  for (const w of words) {
    const term = `%${escapeLike(w)}%`;
    params.push(term, term);
  }
  return {
    sql: `SELECT ${COLUMNS},
       CASE WHEN title LIKE ? THEN 10 ELSE 1 END AS relevance_score
  FROM github_issues
 WHERE ${where.join(' AND ')}
 ORDER BY relevance_score DESC, updated_at DESC
 LIMIT ${LIMIT}`,
    params: [`%${escapeLike(text)}%`, ...params],
  };
}

module.exports = { parseIssueQuery, buildIssueSearch };
