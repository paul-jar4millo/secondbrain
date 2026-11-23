PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_projects` (
	`id` integer PRIMARY KEY NOT NULL,
	`legacy_id` text,
	`title` text NOT NULL,
	`body_md` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "projects_id" CHECK(typeof("__new_projects"."id") = 'integer' AND "__new_projects"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "projects_legacy_id" CHECK("__new_projects"."legacy_id" IS NULL OR (typeof("__new_projects"."legacy_id") = 'text' AND instr("__new_projects"."legacy_id", char(0)) = 0
    AND length(trim("__new_projects"."legacy_id", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)),
	CONSTRAINT "projects_title" CHECK(typeof("__new_projects"."title") = 'text' AND instr("__new_projects"."title", char(0)) = 0
    AND length(trim("__new_projects"."title", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0 AND length("__new_projects"."title") <= 500),
	CONSTRAINT "projects_body_md" CHECK(typeof("__new_projects"."body_md") = 'text'),
	CONSTRAINT "projects_status" CHECK("__new_projects"."status" IN ('active', 'archived')),
	CONSTRAINT "projects_revision" CHECK(typeof("__new_projects"."revision") = 'integer' AND "__new_projects"."revision" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "projects_created_at" CHECK(typeof("__new_projects"."created_at") = 'integer' AND "__new_projects"."created_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "projects_updated_at" CHECK(typeof("__new_projects"."updated_at") = 'integer' AND "__new_projects"."updated_at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
INSERT INTO `__new_projects`("id", "legacy_id", "title", "body_md", "status", "revision", "created_at", "updated_at") SELECT "id", "legacy_id", "title", "body_md", "status", "revision", "created_at", "updated_at" FROM `projects`;--> statement-breakpoint
DROP TABLE `projects`;--> statement-breakpoint
ALTER TABLE `__new_projects` RENAME TO `projects`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `projects_legacy_id_unique` ON `projects` (`legacy_id`);--> statement-breakpoint
CREATE INDEX `projects_status_id` ON `projects` (`status`,`id`);--> statement-breakpoint
CREATE TABLE `__new_tasks` (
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
	CONSTRAINT "tasks_id" CHECK(typeof("__new_tasks"."id") = 'integer' AND "__new_tasks"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "tasks_legacy_id" CHECK("__new_tasks"."legacy_id" IS NULL OR (typeof("__new_tasks"."legacy_id") = 'text' AND instr("__new_tasks"."legacy_id", char(0)) = 0
    AND length(trim("__new_tasks"."legacy_id", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)),
	CONSTRAINT "tasks_title" CHECK(typeof("__new_tasks"."title") = 'text' AND instr("__new_tasks"."title", char(0)) = 0
    AND length(trim("__new_tasks"."title", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0 AND length("__new_tasks"."title") <= 500),
	CONSTRAINT "tasks_body_md" CHECK(typeof("__new_tasks"."body_md") = 'text'),
	CONSTRAINT "tasks_status" CHECK("__new_tasks"."status" IN ('pending', 'doing', 'done', 'cancelled')),
	CONSTRAINT "tasks_priority" CHECK("__new_tasks"."priority" IN (0, 1)),
	CONSTRAINT "tasks_due_on" CHECK("__new_tasks"."due_on" IS NULL OR (
    typeof("__new_tasks"."due_on") = 'text'
    AND "__new_tasks"."due_on" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date("__new_tasks"."due_on", '+0 days') IS "__new_tasks"."due_on"
  )),
	CONSTRAINT "tasks_planned_on" CHECK("__new_tasks"."planned_on" IS NULL OR (
    typeof("__new_tasks"."planned_on") = 'text'
    AND "__new_tasks"."planned_on" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date("__new_tasks"."planned_on", '+0 days') IS "__new_tasks"."planned_on"
  )),
	CONSTRAINT "tasks_recurrence" CHECK("__new_tasks"."recurrence" IN ('daily', 'weekly', 'monthly')),
	CONSTRAINT "tasks_recurrence_day" CHECK("__new_tasks"."recurrence_day" IS NULL OR (
    "__new_tasks"."recurrence" IS 'monthly'
    AND typeof("__new_tasks"."recurrence_day") = 'integer'
    AND "__new_tasks"."recurrence_day" BETWEEN 1 AND 31
  )),
	CONSTRAINT "tasks_revision" CHECK(typeof("__new_tasks"."revision") = 'integer' AND "__new_tasks"."revision" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "tasks_created_at" CHECK(typeof("__new_tasks"."created_at") = 'integer' AND "__new_tasks"."created_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "tasks_updated_at" CHECK(typeof("__new_tasks"."updated_at") = 'integer' AND "__new_tasks"."updated_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "tasks_closed_at" CHECK("__new_tasks"."closed_at" IS NULL OR (
    typeof("__new_tasks"."closed_at") = 'integer' AND "__new_tasks"."closed_at" BETWEEN 0 AND 9007199254740991 AND "__new_tasks"."status" IN ('done', 'cancelled')
  ))
);
--> statement-breakpoint
INSERT INTO `__new_tasks`("id", "legacy_id", "project_id", "title", "body_md", "status", "priority", "due_on", "planned_on", "recurrence", "recurrence_day", "revision", "created_at", "updated_at", "closed_at") SELECT "id", "legacy_id", "project_id", "title", "body_md", "status", "priority", "due_on", "planned_on", "recurrence", "recurrence_day", "revision", "created_at", "updated_at", "closed_at" FROM `tasks`;--> statement-breakpoint
DROP TABLE `tasks`;--> statement-breakpoint
ALTER TABLE `__new_tasks` RENAME TO `tasks`;--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_legacy_id_unique` ON `tasks` (`legacy_id`);--> statement-breakpoint
CREATE INDEX `tasks_project_id_id` ON `tasks` (`project_id`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_status_id` ON `tasks` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_due_on_id` ON `tasks` (`due_on`,`id`);--> statement-breakpoint
CREATE INDEX `tasks_project_id_status_id` ON `tasks` (`project_id`,`status`,`id`);