-- Stop the application and scheduler. Apply add_scheduled_email_delivery_unknown.sql first.
-- Old rows have no historical mailbox binding. Preserve unresolved submissions and
-- keep older, otherwise actionable messages visible for their author to recompose.

-- The nullable foreign keys are snapshots. A change to a referenced value
-- clears the snapshot, even if a later edit restores the same owner/provider.
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'server_email_accounts' AND COLUMN_NAME = 'mailbox_ready'
), 'DO 0', 'ALTER TABLE server_email_accounts
   ADD COLUMN mailbox_ready TINYINT GENERATED ALWAYS AS (
    server_status = ''active'' AND NULLIF(email_password_encrypted, '''') IS NOT NULL
  ) STORED,
   ADD UNIQUE KEY uq_mailbox_owner (id, linked_user_id, mailbox_ready)');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'users' AND COLUMN_NAME = 'active_mail_provider'
), 'DO 0', 'ALTER TABLE users
   ADD COLUMN active_mail_provider VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin GENERATED ALWAYS AS (
    IF(account_type = ''human'' AND role IN (''user'',''moderator'',''admin''), COALESCE(email_provider, ''instance_default''), NULL)
  ) STORED,
   ADD UNIQUE KEY uq_member_mail_provider (id, active_mail_provider)');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @readiness_column = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'server_email_accounts' AND COLUMN_NAME = 'connection_readiness'
), 'connection_readiness', 'mailbox_ready');

SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'scheduled_emails' AND COLUMN_NAME = 'bound_mailbox_id'
), 'DO 0', CONCAT('ALTER TABLE scheduled_emails
   ADD COLUMN bound_mailbox_id INT DEFAULT NULL,
   ADD COLUMN bound_mailbox_owner_id INT DEFAULT NULL,
   ADD COLUMN bound_mailbox_ready TINYINT DEFAULT NULL,
   ADD COLUMN bound_member_id INT DEFAULT NULL,
   ADD COLUMN bound_provider VARCHAR(20) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
   ADD CONSTRAINT fk_scheduled_mailbox_binding FOREIGN KEY (bound_mailbox_id, bound_mailbox_owner_id, bound_mailbox_ready) REFERENCES server_email_accounts (id, linked_user_id, ', @readiness_column, ') ON UPDATE SET NULL ON DELETE SET NULL,
   ADD CONSTRAINT fk_scheduled_member_binding FOREIGN KEY (bound_member_id, bound_provider) REFERENCES users (id, active_mail_provider) ON UPDATE SET NULL ON DELETE SET NULL'));
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- The schema checker can recommend this migration for both missing ENUM values
-- when upgrading directly from v1.0. Park attempts made before #19 while the
-- old enum still identifies them. This survives interruption before or after ALTER.
UPDATE scheduled_emails SET status = 'sending'
  WHERE status IN ('scheduled','failed') AND attempts > 0
    AND NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'scheduled_emails'
        AND COLUMN_NAME = 'status' AND COLUMN_TYPE LIKE '%delivery_unknown%');

ALTER TABLE scheduled_emails MODIFY COLUMN status
  ENUM('scheduled','sending','sent','failed','cancelled','delivery_unknown','connection_changed')
  NOT NULL DEFAULT 'scheduled';

UPDATE scheduled_emails
  SET status = 'delivery_unknown', last_error = 'Delivery confirmation is unavailable for this older attempt. Verify delivery before sending again.'
  WHERE status = 'sending' AND bound_mailbox_id IS NULL AND bound_member_id IS NULL;

UPDATE scheduled_emails
  SET status = 'connection_changed', last_error = 'Mailbox access could not be verified for this older message. Compose a new message from your current mailbox.'
  WHERE status IN ('scheduled','failed') AND bound_mailbox_id IS NULL AND bound_member_id IS NULL;
