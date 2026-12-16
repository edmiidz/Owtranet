-- deliverables.external_id: the sender's own key for a work report, so sending
-- the same report again returns the first one instead of creating another
-- (POST /api/v1/deliverables, server/lib/deliverables.js).
--
-- external_id_owner is the user the key belongs to: the owner of the API token,
-- not the token, so keys survive regenerating it. It is deliberately not a
-- foreign key: it is only part of the key.
--
-- external_id has a binary collation because keys are exact: the default one
-- would treat "run-A" and "run-a" as the same report.
--
-- Existing rows keep NULL in both, which the unique index ignores. Both columns
-- and the index are added in one statement, so a database that has the column
-- (what scripts/check-schema.js looks for) has the index too.
--
-- Safe to re-run: the ALTER is guarded. Apply to EACH instance database.

SET @ddl = (
  SELECT IF(
    COUNT(*) > 0,
    'SELECT ''deliverables.external_id already present, skipping'' AS note',
    'ALTER TABLE deliverables
       ADD COLUMN external_id varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL,
       ADD COLUMN external_id_owner int DEFAULT NULL,
       ADD UNIQUE KEY uniq_deliverables_external_id (external_id_owner, external_id)'
  )
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'deliverables'
    AND COLUMN_NAME = 'external_id'
);
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
