CREATE TABLE `projects` (
	`id` integer PRIMARY KEY NOT NULL,
	`legacy_id` text,
	`title` text NOT NULL,
	`body_md` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "projects_id" CHECK(typeof("projects"."id") = 'integer' AND "projects"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "projects_title" CHECK(length("projects"."title") <= 500 AND instr("projects"."title", char(0)) = 0
    AND length(trim("projects"."title", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "projects_status" CHECK("projects"."status" IN ('active', 'archived')),
	CONSTRAINT "projects_revision" CHECK(typeof("projects"."revision") = 'integer' AND "projects"."revision" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "projects_created_at" CHECK(typeof("projects"."created_at") = 'integer'),
	CONSTRAINT "projects_updated_at" CHECK(typeof("projects"."updated_at") = 'integer')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_legacy_id_unique` ON `projects` (`legacy_id`);--> statement-breakpoint
CREATE INDEX `projects_status_id` ON `projects` (`status`,`id`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` integer PRIMARY KEY NOT NULL,
	`legacy_id` text,
	`project_id` integer,
	`title` text NOT NULL,
	`body_md` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`priority` integer DEFAULT false NOT NULL,
	`due_on` text,
	`planned_on` text,
	`recurrence` text,
	`recurrence_day` integer,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`closed_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "tasks_id" CHECK(typeof("tasks"."id") = 'integer' AND "tasks"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "tasks_title" CHECK(length("tasks"."title") <= 500 AND instr("tasks"."title", char(0)) = 0
    AND length(trim("tasks"."title", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "tasks_status" CHECK("tasks"."status" IN ('pending', 'doing', 'done', 'cancelled')),
	CONSTRAINT "tasks_priority" CHECK("tasks"."priority" IN (0, 1)),
	CONSTRAINT "tasks_due_on" CHECK("tasks"."due_on" IS NULL OR (
    "tasks"."due_on" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date("tasks"."due_on", '+0 days') IS "tasks"."due_on"
  )),
	CONSTRAINT "tasks_planned_on" CHECK("tasks"."planned_on" IS NULL OR (
    "tasks"."planned_on" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date("tasks"."planned_on", '+0 days') IS "tasks"."planned_on"
  )),
	CONSTRAINT "tasks_recurrence" CHECK("tasks"."recurrence" IN ('daily', 'weekly', 'monthly')),
	CONSTRAINT "tasks_recurrence_day" CHECK("tasks"."recurrence_day" IS NULL OR (
    "tasks"."recurrence" IS 'monthly'
    AND typeof("tasks"."recurrence_day") = 'integer'
    AND "tasks"."recurrence_day" BETWEEN 1 AND 31
  )),
	CONSTRAINT "tasks_revision" CHECK(typeof("tasks"."revision") = 'integer' AND "tasks"."revision" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "tasks_created_at" CHECK(typeof("tasks"."created_at") = 'integer'),
	CONSTRAINT "tasks_updated_at" CHECK(typeof("tasks"."updated_at") = 'integer'),
	CONSTRAINT "tasks_closed_at" CHECK("tasks"."closed_at" IS NULL OR (
    typeof("tasks"."closed_at") = 'integer' AND "tasks"."status" IN ('done', 'cancelled')
  ))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_legacy_id_unique` ON `tasks` (`legacy_id`);--> statement-breakpoint
CREATE INDEX `tasks_project_id_id` ON `tasks` (`project_id`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_status_id` ON `tasks` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_due_on_id` ON `tasks` (`due_on`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_project_id_status_id` ON `tasks` (`project_id`,`status`,`id`);