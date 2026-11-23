CREATE TABLE `finance_accounts` (
	`id` integer PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`currency` text NOT NULL,
	`created_at` integer NOT NULL,
	`closed_at` integer,
	CONSTRAINT "finance_accounts_id" CHECK(typeof("finance_accounts"."id") = 'integer' AND "finance_accounts"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "finance_accounts_name" CHECK(typeof("finance_accounts"."name") = 'text' AND instr("finance_accounts"."name", char(0)) = 0
    AND length(trim("finance_accounts"."name", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0 AND length("finance_accounts"."name") <= 500),
	CONSTRAINT "finance_accounts_kind" CHECK("finance_accounts"."kind" IN ('asset', 'liability', 'income', 'expense', 'equity')),
	CONSTRAINT "finance_accounts_currency" CHECK(typeof("finance_accounts"."currency") = 'text' AND length("finance_accounts"."currency") = 3
    AND "finance_accounts"."currency" GLOB '[A-Z][A-Z][A-Z]'),
	CONSTRAINT "finance_accounts_created_at" CHECK(typeof("finance_accounts"."created_at") = 'integer' AND "finance_accounts"."created_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "finance_accounts_closed_at" CHECK("finance_accounts"."closed_at" IS NULL OR (typeof("finance_accounts"."closed_at") = 'integer' AND "finance_accounts"."closed_at" BETWEEN 0 AND 9007199254740991))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `finance_accounts_currency_name` ON `finance_accounts` (`currency`,`name`);--> statement-breakpoint
CREATE UNIQUE INDEX `finance_accounts_id_currency` ON `finance_accounts` (`id`,`currency`);--> statement-breakpoint
CREATE TABLE `finance_idempotency_keys` (
	`operation` text NOT NULL,
	`key` text NOT NULL,
	`request_hash` blob NOT NULL,
	`result` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`operation`, `key`),
	CONSTRAINT "finance_idempotency_keys_operation" CHECK("finance_idempotency_keys"."operation" IN ('create_account', 'close_account', 'record_movement')),
	CONSTRAINT "finance_idempotency_keys_key" CHECK(typeof("finance_idempotency_keys"."key") = 'text' AND instr("finance_idempotency_keys"."key", char(0)) = 0
    AND length(trim("finance_idempotency_keys"."key", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0 AND length("finance_idempotency_keys"."key") <= 100),
	CONSTRAINT "finance_idempotency_keys_request_hash" CHECK(typeof("finance_idempotency_keys"."request_hash") = 'blob' AND length("finance_idempotency_keys"."request_hash") = 32),
	CONSTRAINT "finance_idempotency_keys_result" CHECK(typeof("finance_idempotency_keys"."result") = 'text' AND json_valid("finance_idempotency_keys"."result")),
	CONSTRAINT "finance_idempotency_keys_created_at" CHECK(typeof("finance_idempotency_keys"."created_at") = 'integer' AND "finance_idempotency_keys"."created_at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE TABLE `finance_movements` (
	`id` integer PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`debit_account_id` integer NOT NULL,
	`credit_account_id` integer NOT NULL,
	`currency` text NOT NULL,
	`amount_minor` integer NOT NULL,
	`effective_on` text NOT NULL,
	`memo` text,
	`reverses_id` integer,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`reverses_id`) REFERENCES `finance_movements`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`debit_account_id`,`currency`) REFERENCES `finance_accounts`(`id`,`currency`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`credit_account_id`,`currency`) REFERENCES `finance_accounts`(`id`,`currency`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "finance_movements_id" CHECK(typeof("finance_movements"."id") = 'integer' AND "finance_movements"."id" BETWEEN 1 AND 9007199254740991),
	CONSTRAINT "finance_movements_kind" CHECK("finance_movements"."kind" IN ('opening', 'transfer', 'payment', 'income', 'expense', 'refund', 'reversal')),
	CONSTRAINT "finance_movements_legs" CHECK(typeof("finance_movements"."amount_minor") = 'integer' AND "finance_movements"."amount_minor" > 0
    AND "finance_movements"."debit_account_id" <> "finance_movements"."credit_account_id"),
	CONSTRAINT "finance_movements_currency" CHECK(typeof("finance_movements"."currency") = 'text' AND length("finance_movements"."currency") = 3
    AND "finance_movements"."currency" GLOB '[A-Z][A-Z][A-Z]'),
	CONSTRAINT "finance_movements_effective_on" CHECK("finance_movements"."effective_on" IS NULL OR (
    typeof("finance_movements"."effective_on") = 'text'
    AND "finance_movements"."effective_on" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND date("finance_movements"."effective_on", '+0 days') IS "finance_movements"."effective_on"
  )),
	CONSTRAINT "finance_movements_memo" CHECK("finance_movements"."memo" IS NULL OR (typeof("finance_movements"."memo") = 'text'
    AND instr("finance_movements"."memo", char(0)) = 0 AND length("finance_movements"."memo") <= 1000)),
	CONSTRAINT "finance_movements_reverses_id" CHECK(("finance_movements"."kind" = 'reversal' AND "finance_movements"."reverses_id" IS NOT NULL
    AND "finance_movements"."reverses_id" <> "finance_movements"."id")
    OR ("finance_movements"."kind" <> 'reversal' AND "finance_movements"."reverses_id" IS NULL)),
	CONSTRAINT "finance_movements_created_at" CHECK(typeof("finance_movements"."created_at") = 'integer' AND "finance_movements"."created_at" BETWEEN 0 AND 9007199254740991)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `finance_movements_reverses_id_unique` ON `finance_movements` (`reverses_id`);--> statement-breakpoint
CREATE INDEX `finance_movements_debit_effective_on_id` ON `finance_movements` (`debit_account_id`,`effective_on`,`id`);--> statement-breakpoint
CREATE INDEX `finance_movements_credit_effective_on_id` ON `finance_movements` (`credit_account_id`,`effective_on`,`id`);--> statement-breakpoint
CREATE INDEX `finance_movements_effective_on_id` ON `finance_movements` (`effective_on`,`id`);