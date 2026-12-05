CREATE TABLE `proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`path` text NOT NULL,
	`markdown` text NOT NULL,
	`base_revision` text,
	`status` text NOT NULL,
	`actor` text NOT NULL,
	`author_name` text NOT NULL,
	`author_email` text NOT NULL,
	`source` text,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	`decided_by` text,
	`reason` text,
	`commit_oid` text,
	CONSTRAINT "proposals_kind" CHECK("proposals"."kind" IN ('decision', 'principle', 'note')),
	CONSTRAINT "proposals_status" CHECK("proposals"."status" IN ('pending', 'applied', 'rejected')),
	CONSTRAINT "proposals_id" CHECK(typeof("proposals"."id") = 'text' AND instr("proposals"."id", char(0)) = 0
    AND length(trim("proposals"."id", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_path" CHECK(typeof("proposals"."path") = 'text' AND instr("proposals"."path", char(0)) = 0
    AND length(trim("proposals"."path", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_markdown" CHECK(typeof("proposals"."markdown") = 'text'),
	CONSTRAINT "proposals_actor" CHECK(typeof("proposals"."actor") = 'text' AND instr("proposals"."actor", char(0)) = 0
    AND length(trim("proposals"."actor", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_created_at" CHECK(typeof("proposals"."created_at") = 'integer' AND "proposals"."created_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "proposals_decision" CHECK(("proposals"."status" = 'pending' AND "proposals"."decided_at" IS NULL)
        OR ("proposals"."status" <> 'pending' AND "proposals"."decided_at" IS NOT NULL
          AND typeof("proposals"."decided_by") = 'text' AND instr("proposals"."decided_by", char(0)) = 0
    AND length(trim("proposals"."decided_by", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)),
	CONSTRAINT "proposals_reason" CHECK("proposals"."status" <> 'rejected' OR typeof("proposals"."reason") = 'text' AND instr("proposals"."reason", char(0)) = 0
    AND length(trim("proposals"."reason", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)
);
--> statement-breakpoint
CREATE INDEX `proposals_status_created_idx` ON `proposals` (`status`,`created_at`);