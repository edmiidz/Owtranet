-- Extra addresses a member can sign in with (password, email link, password reset),
-- added by an admin. The account's own email is unchanged and still receives
-- notifications. Idempotent.
CREATE TABLE IF NOT EXISTS `user_alternate_emails` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `email` varchar(255) NOT NULL,
  `added_by` int DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `unique_alternate_email` (`email`),
  KEY `idx_uae_user_id` (`user_id`),
  KEY `added_by` (`added_by`),
  CONSTRAINT `user_alternate_emails_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `user_alternate_emails_ibfk_2` FOREIGN KEY (`added_by`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
