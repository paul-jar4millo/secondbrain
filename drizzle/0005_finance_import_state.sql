CREATE TABLE `finance_import_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`snapshot_digest` text NOT NULL,
	CONSTRAINT "finance_import_state_singleton" CHECK("finance_import_state"."id" = 1)
);
