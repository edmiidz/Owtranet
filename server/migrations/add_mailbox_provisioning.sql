CREATE TABLE IF NOT EXISTS mailbox_provisioning (
  request_id INT PRIMARY KEY,
  user_id INT NOT NULL UNIQUE,
  address VARCHAR(100) NOT NULL UNIQUE,
  owner_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  account_id INT DEFAULT NULL,
  state ENUM('working','needs_attention','ready') NOT NULL,
  step ENUM('identity','maildir','login','activation','complete') NOT NULL,
  last_error VARCHAR(255) DEFAULT NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY (account_id),
  FOREIGN KEY (request_id) REFERENCES email_requests(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (account_id) REFERENCES server_email_accounts(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Stop the app and scheduled sender. The binding migration can run before or after this one.
-- Old queues retain readiness 1 for encrypted legacy accounts. A verified
-- service credential uses readiness 2; revocation permanently clears its FK.
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='server_email_accounts' AND COLUMN_NAME='connection_readiness'
), 'DO 0', 'ALTER TABLE server_email_accounts
   ADD COLUMN service_auth_owner_id INT NULL,
   ADD COLUMN service_auth_address VARCHAR(100) NULL,
   ADD COLUMN service_auth_enabled BOOLEAN NOT NULL DEFAULT FALSE,
   ADD COLUMN connection_readiness TINYINT GENERATED ALWAYS AS (
      CASE WHEN NOT (server_status <=> ''active'') THEN 0
           WHEN service_auth_owner_id IS NOT NULL THEN
             IF(service_auth_enabled
               AND CAST(email_address AS BINARY)=CAST(service_auth_address AS BINARY)
               AND CAST(server_username AS BINARY)=CAST(service_auth_address AS BINARY),2,0)
           WHEN NULLIF(email_password_encrypted,'''') IS NOT NULL THEN 1 ELSE 0 END
   ) STORED,
   ADD UNIQUE KEY uq_mailbox_connection_readiness (id,linked_user_id,connection_readiness)');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- On an older installation with no snapshot FK yet, the binding migration
-- will create it directly against connection_readiness.
SET @ddl = IF(NOT EXISTS (
  SELECT 1 FROM information_schema.KEY_COLUMN_USAGE WHERE CONSTRAINT_SCHEMA=DATABASE()
    AND TABLE_NAME='scheduled_emails' AND COLUMN_NAME='bound_mailbox_ready'
    AND CONSTRAINT_NAME='fk_scheduled_mailbox_binding' AND REFERENCED_COLUMN_NAME='mailbox_ready'
), 'DO 0', 'ALTER TABLE scheduled_emails
  DROP FOREIGN KEY fk_scheduled_mailbox_binding,
  ADD CONSTRAINT fk_scheduled_mailbox_ready FOREIGN KEY
    (bound_mailbox_id,bound_mailbox_owner_id,bound_mailbox_ready)
    REFERENCES server_email_accounts(id,linked_user_id,connection_readiness) ON UPDATE SET NULL ON DELETE SET NULL');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Keep an interrupted retirement unavailable to repair and relink until it is retried.
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
    AND TABLE_NAME='server_email_accounts' AND COLUMN_NAME='routing_state'
), 'DO 0', 'ALTER TABLE server_email_accounts ADD COLUMN routing_state ENUM(''normal'',''retiring'',''retired'') NOT NULL DEFAULT ''normal''');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
