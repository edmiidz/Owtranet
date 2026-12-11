-- Connect to your AI: OAuth 2.1 storage for the MCP connector (Claude,
-- ChatGPT, Claude Code). See server/lib/oauthConnector.js and
-- docs/CONNECT_YOUR_AI.md.
--
--   oauth_clients             one row per assistant registration (RFC 7591); public clients
--   oauth_authorization_codes short-lived, single-use codes from the consent page
--   oauth_grants              one row per connection; holds the current access and
--                             refresh token hashes (SHA-256). Revoked = disconnected.
--
-- Tokens are never stored in plaintext. Additive only. Apply on EACH instance
-- DB; safe to re-run.
CREATE TABLE IF NOT EXISTS `oauth_clients` (
  `client_id` varchar(64) NOT NULL,
  `client_name` varchar(200) DEFAULT NULL,
  `redirect_uris` json NOT NULL,
  `client_uri` varchar(500) DEFAULT NULL,
  `created_ip` varchar(45) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`client_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `oauth_authorization_codes` (
  `code_hash` char(64) NOT NULL,
  `client_id` varchar(64) NOT NULL,
  `user_id` int NOT NULL,
  `redirect_uri` varchar(500) NOT NULL,
  `code_challenge` varchar(128) NOT NULL,
  `scope` varchar(200) NOT NULL,
  `resource` varchar(300) DEFAULT NULL,
  `expires_at` datetime NOT NULL COMMENT 'UTC',
  `used_at` datetime DEFAULT NULL COMMENT 'UTC',
  `grant_id` int DEFAULT NULL COMMENT 'oauth_grants.id this code produced',
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`code_hash`),
  KEY `idx_oauth_codes_user` (`user_id`),
  KEY `idx_oauth_codes_expires` (`expires_at`),
  CONSTRAINT `oauth_codes_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `oauth_grants` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `client_id` varchar(64) NOT NULL,
  `client_name` varchar(200) DEFAULT NULL,
  `scope` varchar(200) NOT NULL,
  `access_token_hash` char(64) DEFAULT NULL,
  `access_expires_at` datetime DEFAULT NULL COMMENT 'UTC',
  `refresh_token_hash` char(64) DEFAULT NULL,
  `refresh_expires_at` datetime DEFAULT NULL COMMENT 'UTC',
  `last_used_at` datetime DEFAULT NULL COMMENT 'UTC',
  `last_used_ip` varchar(45) DEFAULT NULL,
  `revoked_at` datetime DEFAULT NULL COMMENT 'UTC',
  `revoked_reason` varchar(100) DEFAULT NULL,
  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_oauth_grants_access` (`access_token_hash`),
  UNIQUE KEY `uq_oauth_grants_refresh` (`refresh_token_hash`),
  KEY `idx_oauth_grants_user` (`user_id`,`revoked_at`),
  CONSTRAINT `oauth_grants_user_fk` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
