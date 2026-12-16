-- Tally (server/lib/tallyRun.js): which GitHub commits and issues have been
-- counted, and the daily report each one went into.
--
-- tally_reports: one row per member and day. submitted_at stays NULL until the
--   deliverable exists; the next run submits whatever was left. deliverable_id
--   is not a foreign key: deleting the deliverable must not cause a resubmission.
-- tally_items: one row per commit or issue, kept for good so nothing is counted
--   twice. report_id is NULL while late work waits for the member's next report.
--   occurred_at is UTC.
--
-- Safe to re-run. Apply to EACH instance database.

CREATE TABLE IF NOT EXISTS `tally_reports` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `day` date NOT NULL,
  `minutes` int NOT NULL,
  `deliverable_id` int DEFAULT NULL,
  `submitted_at` datetime DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `unique_user_day` (`user_id`,`day`),
  KEY `idx_tally_reports_submitted` (`submitted_at`),
  CONSTRAINT `tally_reports_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `tally_items` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` int NOT NULL,
  `report_id` int DEFAULT NULL,
  `item_key` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `kind` enum('commit','issue') NOT NULL,
  `repo` varchar(150) NOT NULL,
  `ref` varchar(64) NOT NULL,
  `pull_request` int DEFAULT NULL,
  `title` varchar(255) NOT NULL,
  `occurred_at` datetime NOT NULL,
  `minutes` int NOT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `unique_item` (`item_key`),
  KEY `user_id` (`user_id`),
  KEY `report_id` (`report_id`),
  KEY `idx_tally_items_occurred` (`occurred_at`),
  CONSTRAINT `tally_items_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `tally_items_ibfk_2` FOREIGN KEY (`report_id`) REFERENCES `tally_reports` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
