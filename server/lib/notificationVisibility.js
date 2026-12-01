const { visiblePostsWhere } = require('./postVisibility');

// Notifications retain navigation data from their original creation time. Check
// the underlying item again before returning an excerpt or counting its badge.
function visibleNotificationsWhere(userId) {
  const posts = visiblePostsWhere('p', userId);
  const sql = `CASE
    WHEN n.type = 'new_comment' OR (n.type = 'mention' AND n.data->>'$.entityType' IN ('post', 'comment'))
    THEN EXISTS (
      SELECT 1 FROM posts p WHERE p.id = CASE
        WHEN n.type = 'new_comment' THEN n.data->>'$.postId'
        WHEN n.data->>'$.entityType' = 'post' THEN n.data->>'$.entityId'
        ELSE (SELECT c.post_id FROM comments c WHERE c.id = n.data->>'$.entityId')
      END AND ${posts.sql}
    )
    WHEN n.type = 'mention' AND n.data->>'$.entityType' = 'group_message'
    THEN EXISTS (
      SELECT 1 FROM group_messages msg JOIN group_members m ON m.group_id = msg.group_id
      JOIN \`groups\` g ON g.id = msg.group_id
      WHERE msg.id = n.data->>'$.entityId' AND m.user_id = n.user_id AND msg.is_deleted = 0 AND g.is_active = 1
    )
    ELSE TRUE END`;
  return { sql, params: posts.params };
}

module.exports = { visibleNotificationsWhere };
