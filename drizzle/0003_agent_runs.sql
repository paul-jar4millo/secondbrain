CREATE TABLE `agent_runs` (
	`id` integer PRIMARY KEY NOT NULL,
	`task_id` integer NOT NULL,
	`role_id` text NOT NULL,
	`requested_by` text NOT NULL,
	`start_key` text NOT NULL,
	`agent_ref` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`exit_code` integer,
	`error_code` text,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "agent_runs_id" CHECK(typeof("agent_runs"."id") = 'integer' AND "agent_runs"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "agent_runs_role_id" CHECK(typeof("agent_runs"."role_id") = 'text' AND instr("agent_runs"."role_id", char(0)) = 0
    AND length(trim("agent_runs"."role_id", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "agent_runs_requested_by" CHECK(typeof("agent_runs"."requested_by") = 'text' AND instr("agent_runs"."requested_by", char(0)) = 0
    AND length(trim("agent_runs"."requested_by", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "agent_runs_start_key_text" CHECK(typeof("agent_runs"."start_key") = 'text' AND instr("agent_runs"."start_key", char(0)) = 0
    AND length(trim("agent_runs"."start_key", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "agent_runs_agent_ref" CHECK(typeof("agent_runs"."agent_ref") = 'text' AND instr("agent_runs"."agent_ref", char(0)) = 0
    AND length(trim("agent_runs"."agent_ref", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "agent_runs_created_at" CHECK(typeof("agent_runs"."created_at") = 'integer' AND "agent_runs"."created_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "agent_runs_started_at" CHECK("agent_runs"."started_at" IS NULL OR (typeof("agent_runs"."started_at") = 'integer' AND "agent_runs"."started_at" BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "agent_runs_finished_at" CHECK("agent_runs"."finished_at" IS NULL OR (typeof("agent_runs"."finished_at") = 'integer' AND "agent_runs"."finished_at" BETWEEN 0 AND 9007199254740991)),
	CONSTRAINT "agent_runs_status" CHECK((
    ("agent_runs"."status" = 'starting' AND "agent_runs"."started_at" IS NULL AND "agent_runs"."finished_at" IS NULL)
    OR ("agent_runs"."status" = 'running' AND "agent_runs"."started_at" IS NOT NULL AND "agent_runs"."finished_at" IS NULL)
    OR ("agent_runs"."status" IN ('succeeded', 'failed', 'interrupted') AND "agent_runs"."finished_at" IS NOT NULL)
  ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_active_slot` ON `agent_runs` ((1)) WHERE "agent_runs"."status" IN ('starting', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX `agent_runs_start_key` ON `agent_runs` (`requested_by`,`start_key`);--> statement-breakpoint
CREATE INDEX `agent_runs_task_id_id` ON `agent_runs` (`task_id`,`id`);--> statement-breakpoint
CREATE TABLE `run_events` (
	`run_id` integer NOT NULL,
	`seq` integer NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	PRIMARY KEY(`run_id`, `seq`),
	FOREIGN KEY (`run_id`) REFERENCES `agent_runs`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "run_events_seq" CHECK(typeof("run_events"."seq") = 'integer' AND "run_events"."seq" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "run_events_at" CHECK(typeof("run_events"."at") = 'integer' AND "run_events"."at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "run_events_kind" CHECK("run_events"."kind" IN ('state', 'message', 'tool', 'error')),
	CONSTRAINT "run_events_payload" CHECK(json_valid("run_events"."payload") AND json_type("run_events"."payload") = 'object')
);
