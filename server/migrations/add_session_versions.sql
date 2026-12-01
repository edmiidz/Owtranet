-- Apply before restarting all workspace app instances. Existing sessions, email login
-- links and reset links require a fresh sign-in or request. Safe to rerun.
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE()
    AND table_name = 'users' AND column_name = 'session_version'
), 'SELECT 1', 'ALTER TABLE users ADD COLUMN session_version INT UNSIGNED NOT NULL DEFAULT 1');
PREPARE migration FROM @ddl;
EXECUTE migration;
DEALLOCATE PREPARE migration;
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE()
    AND table_name = 'email_auth_tokens' AND column_name = 'session_version'
), 'SELECT 1', 'ALTER TABLE email_auth_tokens ADD COLUMN session_version INT UNSIGNED NOT NULL DEFAULT 0');
PREPARE migration FROM @ddl;
EXECUTE migration;
DEALLOCATE PREPARE migration;
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE()
    AND table_name = 'password_reset_tokens' AND column_name = 'session_version'
), 'SELECT 1', 'ALTER TABLE password_reset_tokens ADD COLUMN session_version INT UNSIGNED NOT NULL DEFAULT 0');
PREPARE migration FROM @ddl;
EXECUTE migration;
DEALLOCATE PREPARE migration;
