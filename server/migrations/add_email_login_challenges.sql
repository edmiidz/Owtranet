-- Stop older app instances before applying. The single MySQL 8 ALTER is atomic.
-- Existing high-entropy magic links retain their expiration and session version.
-- Historical plaintext OTPs and their index are removed. Legacy rows have no
-- challenge ID, so code sign-in always requires a newly requested email.
SET @ddl = IF(EXISTS (
  SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE()
    AND table_name = 'email_auth_tokens' AND column_name = 'otp_code'
), 'ALTER TABLE email_auth_tokens
    DROP COLUMN otp_code,
    ADD COLUMN challenge_id CHAR(32) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
    ADD COLUMN otp_digest BINARY(32) DEFAULT NULL,
    ADD COLUMN attempts_remaining TINYINT UNSIGNED NOT NULL DEFAULT 5,
    ADD UNIQUE KEY uq_email_challenge (challenge_id)', 'SELECT 1');
PREPARE migration FROM @ddl;
EXECUTE migration;
DEALLOCATE PREPARE migration;
