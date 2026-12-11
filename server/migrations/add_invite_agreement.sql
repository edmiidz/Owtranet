-- Invite someone under a chosen agreement.
--
-- invite_codes.agreement_version_id: the agreement the invitee joins under.
-- NULL keeps the old behaviour (the active team agreement). When set, verifying
-- the email creates a user_agreement_assignments row with gates_access = 1 and
-- leaves the member at role 'pending_agreement' until they sign it; they are
-- never shown the team agreement.
--
-- user_agreement_assignments.gates_access: 1 = signing this assignment is what
-- lets a pending_agreement member in. Signing the last pending gated assignment
-- promotes them to 'user'. 0 (all existing rows) = no effect on access.
--
-- Safe to re-run: every change is guarded. Apply to EACH instance database.

SET @ddl = (
  SELECT IF(
    COUNT(*) > 0,
    'SELECT ''invite_codes.agreement_version_id already present, skipping'' AS note',
    'ALTER TABLE invite_codes ADD COLUMN agreement_version_id int DEFAULT NULL AFTER name'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'invite_codes'
    AND COLUMN_NAME = 'agreement_version_id'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl = (
  SELECT IF(
    COUNT(*) > 0,
    'SELECT ''invite_codes_ibfk_agreement already present, skipping'' AS note',
    'ALTER TABLE invite_codes ADD CONSTRAINT invite_codes_ibfk_agreement FOREIGN KEY (agreement_version_id) REFERENCES agreement_versions (id) ON DELETE SET NULL'
  )
  FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'invite_codes'
    AND CONSTRAINT_NAME = 'invite_codes_ibfk_agreement'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl = (
  SELECT IF(
    COUNT(*) > 0,
    'SELECT ''user_agreement_assignments.gates_access already present, skipping'' AS note',
    'ALTER TABLE user_agreement_assignments ADD COLUMN gates_access tinyint(1) NOT NULL DEFAULT 0 AFTER status'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'user_agreement_assignments'
    AND COLUMN_NAME = 'gates_access'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
