CREATE TABLE `cloud_uploads` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`backup_id` integer,
	`server_id` text NOT NULL,
	`target` text NOT NULL,
	`file_name` text NOT NULL,
	`remote_path` text NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`kind` text NOT NULL,
	`backup_at` text NOT NULL,
	`status` text NOT NULL,
	`error` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_try_at` text,
	`uploaded_at` text,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `cloud_uploads_server` ON `cloud_uploads` (`server_id`,`target`);--> statement-breakpoint
CREATE INDEX `cloud_uploads_backup` ON `cloud_uploads` (`backup_id`);