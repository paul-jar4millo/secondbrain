CREATE TABLE `notes_sync_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`phase` text NOT NULL,
	`last_success_at` integer,
	`pre_rebase_oid` text,
	`conflict_upstream_oid` text,
	`conflict_paths` text,
	`issue_code` text,
	`issue_since` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "notes_sync_state_singleton" CHECK("notes_sync_state"."id" = 1),
	CONSTRAINT "notes_sync_state_phase" CHECK("notes_sync_state"."phase" IN ('idle', 'syncing', 'degraded', 'paused')),
	CONSTRAINT "notes_sync_state_issue" CHECK("notes_sync_state"."phase" NOT IN ('degraded', 'paused') OR ("notes_sync_state"."issue_code" IS NOT NULL AND "notes_sync_state"."issue_since" IS NOT NULL)),
	CONSTRAINT "notes_sync_state_issue_code" CHECK("notes_sync_state"."issue_code" IS NULL OR (typeof("notes_sync_state"."issue_code") = 'text' AND instr("notes_sync_state"."issue_code", char(0)) = 0
    AND length(trim("notes_sync_state"."issue_code", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)),
	CONSTRAINT "notes_sync_state_conflict_paths" CHECK("notes_sync_state"."conflict_paths" IS NULL OR (json_valid("notes_sync_state"."conflict_paths") AND json_type("notes_sync_state"."conflict_paths") = 'array')),
	CONSTRAINT "notes_sync_state_last_success_at" CHECK("notes_sync_state"."last_success_at" IS NULL OR (typeof("notes_sync_state"."last_success_at") = 'integer' AND "notes_sync_state"."last_success_at" BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "notes_sync_state_issue_since" CHECK("notes_sync_state"."issue_since" IS NULL OR (typeof("notes_sync_state"."issue_since") = 'integer' AND "notes_sync_state"."issue_since" BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "notes_sync_state_updated_at" CHECK(typeof("notes_sync_state"."updated_at") = 'integer' AND "notes_sync_state"."updated_at" BETWEEN 0 AND 9007199254740991)
);
