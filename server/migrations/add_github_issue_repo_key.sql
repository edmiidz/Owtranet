-- github_issues: one row per (repository, issue number), plus is_pull_request.
--
-- The table used to be unique on issue_number alone, so with more than one repo
-- in GITHUB_SYNC_REPOS, #42 of one repo and #42 of another overwrote each other
-- on every sync and only one of them was ever stored. Search now lists every
-- repo's #42, so the key has to include the repo.
--
-- The rows stored under the old key can't be trusted (a row's title may belong
-- to one repo and its link to another), and the table is only a cache of
-- GitHub, so the key change empties it. The next sync, 30 s after the server
-- starts and every 10 minutes after, refills every configured repo in full.
--
-- Safe to re-run: each step checks first and only the first run empties the
-- table. Apply to EACH instance database.

-- 1. is_pull_request (GitHub's issue list includes pull requests).
SET @ddl = (
  SELECT IF(
    COUNT(*) > 0,
    'SELECT ''github_issues.is_pull_request already present, skipping'' AS note',
    'ALTER TABLE github_issues ADD COLUMN is_pull_request tinyint(1) NOT NULL DEFAULT 0'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'github_issues'
    AND COLUMN_NAME = 'is_pull_request'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 2. Is the old key, unique on issue_number ALONE, still there? (Some older
--    schemas have a `unique_issue` over two columns; those are left alone.)
SET @old_key = (
  SELECT IF(COUNT(*) = 1 AND MAX(COLUMN_NAME) = 'issue_number', 1, 0)
  FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'github_issues'
    AND INDEX_NAME = 'unique_issue'
);

-- 3. Empty the cache, only when replacing the old key.
SET @ddl = IF(@old_key > 0,
  'DELETE FROM github_issues',
  'SELECT ''github_issues already keyed by repo, keeping rows'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 4. Swap the key. repo_name becomes required: a row without a repo can't be told apart.
SET @ddl = IF(@old_key > 0,
  'ALTER TABLE github_issues
     MODIFY repo_name varchar(100) NOT NULL,
     DROP INDEX unique_issue,
     ADD UNIQUE KEY unique_repo_issue (repo_name, issue_number)',
  'SELECT ''github_issues.unique_repo_issue already present, skipping'' AS note');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
