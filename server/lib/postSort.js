// Sort orders for post lists (GET /api/posts: the forum list and the
// dashboard News Stream).
//
// "activity" ranks a post by its most recent real activity: when it was
// created, last edited, or last commented on. Edits come from post_revisions,
// not posts.updated_at: until the view counter stopped touching it,
// updated_at was bumped by every page view (ON UPDATE CURRENT_TIMESTAMP), so
// on existing instances it means "last viewed" more often than "last edited".
// Baseline revisions are skipped for the same reason (they copy updated_at),
// and so are minor edits (post_revisions.is_minor: a typo fix, or a job adding
// prev/next links to a series). A tag-only save records no revision and so
// doesn't count as activity either.

const LAST_EDIT_SQL = `(SELECT MAX(pr.created_at) FROM post_revisions pr
     WHERE pr.post_id = p.id AND pr.is_minor = 0
       AND (pr.edited_via IS NULL OR pr.edited_via != 'baseline'))`;
const LAST_COMMENT_SQL = `(SELECT MAX(ca.created_at) FROM comments ca WHERE ca.post_id = p.id)`;

// Extra SELECT columns for the activity sort. GREATEST() is NULL if any
// argument is, so each part falls back to created_at.
const ACTIVITY_COLUMNS = `,
             ${LAST_EDIT_SQL} AS last_edited_at,
             ${LAST_COMMENT_SQL} AS last_comment_at,
             GREATEST(p.created_at,
                      COALESCE(${LAST_EDIT_SQL}, p.created_at),
                      COALESCE(${LAST_COMMENT_SQL}, p.created_at)) AS last_activity_at`;

const ORDERS = {
  recent: 'p.created_at DESC',
  activity: 'last_activity_at DESC, p.created_at DESC',
  popular: 'score DESC, p.created_at DESC',
  views: 'p.view_count DESC, p.created_at DESC',
  unanswered: 'comment_count ASC, p.created_at DESC',
  oldest: 'p.created_at ASC',
};

// Returns the ORDER BY clause and any extra SELECT columns for a sort name.
// Unknown names fall back to "recent".
function postSort(sort) {
  const key = Object.prototype.hasOwnProperty.call(ORDERS, sort) ? sort : 'recent';
  return {
    sort: key,
    orderBy: ORDERS[key],
    extraColumns: key === 'activity' ? ACTIVITY_COLUMNS : '',
  };
}

// What last happened to a post, for the "Updated" / "New comment" label.
// Takes a row from the activity sort; returns 'created', 'edited' or 'comment'.
// An edit within a minute of creation counts as creation (revision 1 is
// written right after the INSERT).
function activityKind(row) {
  const t = (v) => (v ? new Date(v).getTime() : 0);
  const created = t(row.created_at);
  const edited = t(row.last_edited_at);
  const commented = t(row.last_comment_at);
  if (commented > created && commented >= edited) return 'comment';
  if (edited - created > 60 * 1000) return 'edited';
  return 'created';
}

module.exports = { postSort, activityKind };
