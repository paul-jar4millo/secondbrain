CREATE TABLE `active_finance_records` (
	`id` integer PRIMARY KEY NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`record` text NOT NULL,
	`archived` integer DEFAULT false NOT NULL,
	`movement_id` integer,
	FOREIGN KEY (`movement_id`) REFERENCES `finance_movements`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "active_finance_revision_positive" CHECK("active_finance_records"."revision" > 0),
	CONSTRAINT "active_finance_record_object" CHECK(json_valid("active_finance_records"."record") AND json_type("active_finance_records"."record") = 'object')
);
--> statement-breakpoint
ALTER TABLE `finance_import_state` ADD `active_records_imported` integer DEFAULT false NOT NULL;