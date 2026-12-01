-- Apply add_session_versions.sql first. Stop the old push worker
-- and API until both are upgraded. Old registrations require a fresh login
-- session registration before they can deliver another notification.
CREATE TABLE IF NOT EXISTS mobile_push_sessions (
  id BINARY(32) NOT NULL PRIMARY KEY,
  registration_order BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE,
  user_id INT NOT NULL,
  session_version INT NOT NULL,
  expires_at DATETIME NOT NULL COMMENT 'UTC workspace session expiry',
  receipt_hash BINARY(32) NOT NULL UNIQUE,
  revoked TINYINT(1) NOT NULL DEFAULT 0,
  KEY idx_mobile_push_session_expiry (expires_at),
  CONSTRAINT fk_mobile_push_session_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'mobile_devices' AND COLUMN_NAME = 'push_session_id'
), 'DO 0', 'ALTER TABLE mobile_devices
  MODIFY COLUMN push_token VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  ADD COLUMN push_session_id BINARY(32) DEFAULT NULL,
  ADD COLUMN lease_expires_at DATETIME DEFAULT NULL,
  ADD COLUMN registration_version INT UNSIGNED NOT NULL DEFAULT 0,
  ADD CONSTRAINT fk_mobile_device_session FOREIGN KEY (push_session_id) REFERENCES mobile_push_sessions (id) ON DELETE SET NULL');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
UPDATE mobile_devices SET is_active = 0 WHERE push_session_id IS NULL AND is_active = 1;
