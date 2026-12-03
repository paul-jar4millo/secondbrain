ALTER TABLE `active_finance_records` ADD `created_by_role` text;--> statement-breakpoint
ALTER TABLE `active_finance_records` ADD `updated_by_role` text;--> statement-breakpoint
ALTER TABLE `finance_accounts` ADD `created_by_role` text;--> statement-breakpoint
ALTER TABLE `finance_accounts` ADD `closed_by_role` text;--> statement-breakpoint
ALTER TABLE `finance_movements` ADD `created_by_role` text;