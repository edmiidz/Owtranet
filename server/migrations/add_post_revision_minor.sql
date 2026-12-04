-- post_revisions.is_minor: a "minor edit" (typo fix, adding prev/next links to
-- a series) is kept in the post's history like any other edit but does not
-- move the post up the News Stream (sort=activity, server/lib/postSort.js).
-- Set from the editor's "Minor edit" checkbox or `minor: true` on
-- PUT /api/v1/forum/posts/:id.
--
-- Needs add_post_revisions.sql first. Safe to re-run: the ADD COLUMN is
-- guarded. Apply to EACH instance database.

SET @ddl = (
  SELECT IF(
    COUNT(*) > 0,
    'SELECT ''post_revisions.is_minor already present, skipping'' AS note',
    'ALTER TABLE post_revisions ADD COLUMN is_minor tinyint(1) NOT NULL DEFAULT 0 AFTER change_note'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'post_revisions'
    AND COLUMN_NAME = 'is_minor'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
