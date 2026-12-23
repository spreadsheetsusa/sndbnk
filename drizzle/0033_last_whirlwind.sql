CREATE TABLE `track_slug_alias` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`track_id` text NOT NULL,
	`slug` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`track_id`) REFERENCES `track`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `track_slug_alias_userId_slug_uidx` ON `track_slug_alias` (`user_id`,`slug`);--> statement-breakpoint
CREATE INDEX `track_slug_alias_trackId_idx` ON `track_slug_alias` (`track_id`);