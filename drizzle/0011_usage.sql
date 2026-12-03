CREATE TABLE `checkins` (
	`id` integer PRIMARY KEY NOT NULL,
	`score` integer NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT "checkins_score" CHECK(typeof("checkins"."score") = 'integer' AND "checkins"."score" BETWEEN 1 AND 5),
	CONSTRAINT "checkins_at" CHECK(typeof("checkins"."at") = 'integer' AND "checkins"."at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE INDEX `checkins_at_idx` ON `checkins` (`at`);--> statement-breakpoint
CREATE TABLE `usage_events` (
	`id` integer PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`role_id` text NOT NULL,
	`at` integer NOT NULL,
	CONSTRAINT "usage_events_kind" CHECK("usage_events"."kind" IN ('notes_search', 'notes_read', 'brief_get', 'session_brief')),
	CONSTRAINT "usage_events_role_id" CHECK(typeof("usage_events"."role_id") = 'text' AND instr("usage_events"."role_id", char(0)) = 0
    AND length(trim("usage_events"."role_id", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "usage_events_at" CHECK(typeof("usage_events"."at") = 'integer' AND "usage_events"."at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE INDEX `usage_events_at_idx` ON `usage_events` (`at`);