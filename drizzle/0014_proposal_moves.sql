PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`path` text NOT NULL,
	`from_path` text,
	`markdown` text NOT NULL,
	`applied_markdown` text,
	`base_revision` text,
	`status` text NOT NULL,
	`actor` text NOT NULL,
	`author_name` text NOT NULL,
	`author_email` text NOT NULL,
	`source` text,
	`created_at` integer NOT NULL,
	`decided_at` integer,
	`decided_by` text,
	`decided_via` text,
	`reason` text,
	`commit_oid` text,
	CONSTRAINT "proposals_kind" CHECK("__new_proposals"."kind" IN ('decision', 'principle', 'note', 'move')),
	CONSTRAINT "proposals_from_path" CHECK(("__new_proposals"."kind" = 'move') = ("__new_proposals"."from_path" IS NOT NULL AND typeof("__new_proposals"."from_path") = 'text' AND instr("__new_proposals"."from_path", char(0)) = 0
    AND length(trim("__new_proposals"."from_path", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)),
	CONSTRAINT "proposals_status" CHECK("__new_proposals"."status" IN ('pending', 'applied', 'rejected')),
	CONSTRAINT "proposals_id" CHECK(typeof("__new_proposals"."id") = 'text' AND instr("__new_proposals"."id", char(0)) = 0
    AND length(trim("__new_proposals"."id", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_path" CHECK(typeof("__new_proposals"."path") = 'text' AND instr("__new_proposals"."path", char(0)) = 0
    AND length(trim("__new_proposals"."path", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_markdown" CHECK(typeof("__new_proposals"."markdown") = 'text'),
	CONSTRAINT "proposals_actor" CHECK(typeof("__new_proposals"."actor") = 'text' AND instr("__new_proposals"."actor", char(0)) = 0
    AND length(trim("__new_proposals"."actor", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_created_at" CHECK(typeof("__new_proposals"."created_at") = 'integer' AND "__new_proposals"."created_at" BETWEEN 0 AND 9007199254740991),
	CONSTRAINT "proposals_decided_via" CHECK("__new_proposals"."decided_via" IS NULL OR typeof("__new_proposals"."decided_via") = 'text' AND instr("__new_proposals"."decided_via", char(0)) = 0
    AND length(trim("__new_proposals"."decided_via", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0),
	CONSTRAINT "proposals_decision" CHECK(("__new_proposals"."status" = 'pending' AND "__new_proposals"."decided_at" IS NULL)
        OR ("__new_proposals"."status" <> 'pending' AND "__new_proposals"."decided_at" IS NOT NULL
          AND typeof("__new_proposals"."decided_by") = 'text' AND instr("__new_proposals"."decided_by", char(0)) = 0
    AND length(trim("__new_proposals"."decided_by", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)),
	CONSTRAINT "proposals_reason" CHECK("__new_proposals"."status" <> 'rejected' OR typeof("__new_proposals"."reason") = 'text' AND instr("__new_proposals"."reason", char(0)) = 0
    AND length(trim("__new_proposals"."reason", char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196, 8197,
    8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279))) > 0)
);
--> statement-breakpoint
INSERT INTO `__new_proposals`("id", "kind", "path", "from_path", "markdown", "applied_markdown", "base_revision", "status", "actor", "author_name", "author_email", "source", "created_at", "decided_at", "decided_by", "decided_via", "reason", "commit_oid") SELECT "id", "kind", "path", NULL, "markdown", "applied_markdown", "base_revision", "status", "actor", "author_name", "author_email", "source", "created_at", "decided_at", "decided_by", "decided_via", "reason", "commit_oid" FROM `proposals`;--> statement-breakpoint
DROP TABLE `proposals`;--> statement-breakpoint
ALTER TABLE `__new_proposals` RENAME TO `proposals`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `proposals_status_created_idx` ON `proposals` (`status`,`created_at`);