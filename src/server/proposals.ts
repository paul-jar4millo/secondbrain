/**
 * Proposals (#62): agents propose changes to notes, and only the owner
 * applies them. Approve and reject are core functions for the owner's path
 * (`sb inbox`, #63); no MCP tool calls them, for any token (audit F3).
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, count, eq, gte, inArray } from "drizzle-orm";
import { z } from "zod";
import { type Credential, isOwner } from "./auth/credentials.js";
import { DEFAULT_MAX_PENDING_PROPOSALS } from "./config.js";
import type { Database } from "./data/db.js";
import {
  type ProposalStatus,
  proposalStatuses,
  proposals,
} from "./data/schema/proposals.js";
import { usageEvents } from "./data/schema/usage.js";
import { DataError } from "./data/shared.js";
import { parseModelNote } from "./model/notes.js";
import {
  APPROVED_BY_TRAILER,
  APPROVED_VIA_TRAILER,
  type NotesStore,
  type NotesView,
  PROPOSAL_TRAILER,
  type ProposalTarget,
  RevisionConflictError,
} from "./notes/index.js";
import { isMissing, normalizeNotePath } from "./notes/paths.js";

export type Proposal = typeof proposals.$inferSelect;

/** The `/status` component for proposals. */
export const PROPOSALS_COMPONENT = "proposals";

/** `decided_by` of a proposal found applied in Git history without an approver. */
export const RECONCILER = "reconcile";

export const proposeSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  markdown: z.string(),
  expectedHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
  source: z.string().trim().min(1).max(500).optional(),
});

export const moveSchema = z.strictObject({
  from: z.string().min(1).max(4096),
  to: z.string().min(1).max(4096),
  expectedHash: z.string().regex(/^[0-9a-f]{64}$/),
  source: z.string().trim().min(1).max(500).optional(),
});

export const rejectSchema = z.strictObject({
  id: z.string().min(1).max(64),
  reason: z.string().trim().min(1).max(1000),
});

function conflict(message: string): DataError {
  return new DataError("CONFLICT", message);
}

/**
 * The words of the cap error that `sb model import` matches to tell it from
 * a `CONFLICT` about an existing note.
 */
export const PENDING_CAP_MESSAGE = "pending proposals, the most allowed";

export interface ProposeOptions {
  /** Pending proposals one role may have; the next one is refused. */
  maxPending?: number;
  now?: number;
}

const pendingOf = (roleId: string) =>
  and(eq(proposals.actor, roleId), eq(proposals.status, "pending"));

/**
 * Records a proposal from an agent. The base revision is checked now, so an
 * agent learns at once that it worked from a stale note, and again when the
 * owner approves. A role at its pending cap is refused until the owner
 * decides some of its proposals.
 */
export async function createProposal(
  db: Database,
  view: NotesView,
  credential: Credential,
  input: z.infer<typeof proposeSchema>,
  {
    maxPending = DEFAULT_MAX_PENDING_PROPOSALS,
    now = Date.now(),
  }: ProposeOptions = {},
): Promise<Proposal> {
  const path = normalizeNotePath(input.path);
  // A note the caller may not see does not exist for it (ADR-0012).
  if (!credential.notesVisible(path))
    throw new DataError("NOT_FOUND", "Note was not found");
  const model = parseModelNote(input.markdown);
  if (!model.ok) {
    throw new DataError(
      "VALIDATION_ERROR",
      `Invalid decision or principle front matter:\n${model.issues}`,
    );
  }
  const current = await view.read(path).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if ((current?.revision ?? null) !== input.expectedHash) {
    throw conflict(
      "Note revision differs. Read the note again and propose against its current hash, or null for a new note.",
    );
  }
  return insertCapped(db, credential, maxPending, {
    kind: model.note?.kind ?? "note",
    path,
    markdown: input.markdown,
    baseRevision: input.expectedHash,
    source: input.source ?? null,
    createdAt: now,
  });
}

/**
 * Records a proposal to move or rename a note (ADR-0020). The row keeps the
 * source's content and revision, so approval and T20 checks work as for a
 * write. A destination the caller can see must be free; one it cannot see
 * is checked only at approval, so the answer never reveals a hidden note.
 */
export async function createMoveProposal(
  db: Database,
  view: NotesView,
  credential: Credential,
  input: z.infer<typeof moveSchema>,
  {
    maxPending = DEFAULT_MAX_PENDING_PROPOSALS,
    now = Date.now(),
  }: ProposeOptions = {},
): Promise<Proposal> {
  const from = normalizeNotePath(input.from);
  const to = normalizeNotePath(input.to);
  if (from.toLowerCase() === to.toLowerCase()) {
    throw new DataError(
      "VALIDATION_ERROR",
      "The destination must differ from the source by more than letter case.",
    );
  }
  // view.read fails as NOT_FOUND for a source the caller may not see.
  const current = await view.read(from);
  if (current.revision !== input.expectedHash) {
    throw conflict(
      "Note revision differs. Read the note again and propose against its current hash.",
    );
  }
  if (credential.notesVisible(to)) {
    const taken = await view.read(to).then(
      () => true,
      (error: unknown) => {
        if (isMissing(error)) return false;
        throw error;
      },
    );
    if (taken) throw conflict("A note already exists at the destination.");
  }
  return insertCapped(db, credential, maxPending, {
    kind: "move",
    path: to,
    fromPath: from,
    markdown: current.content,
    baseRevision: current.revision,
    source: input.source ?? null,
    createdAt: now,
  });
}

/**
 * Count and insert under one write lock, so two concurrent proposals cannot
 * both pass the cap. The owner is not capped: the cap protects the owner
 * from agents, and the owner's own imports (`sb model import`) may propose a
 * whole folder at once.
 */
function insertCapped(
  db: Database,
  credential: Credential,
  maxPending: number,
  values: Pick<
    typeof proposals.$inferInsert,
    | "kind"
    | "path"
    | "fromPath"
    | "markdown"
    | "baseRevision"
    | "source"
    | "createdAt"
  >,
): Proposal {
  return db.transaction(
    (tx) => {
      const pending = isOwner(credential)
        ? 0
        : (tx
            .select({ total: count() })
            .from(proposals)
            .where(pendingOf(credential.roleId))
            .get()?.total ?? 0);
      if (pending >= maxPending) {
        throw conflict(
          `This role already has ${pending} ${PENDING_CAP_MESSAGE}. Ask the user to decide them with sb inbox before proposing more.`,
        );
      }
      return tx
        .insert(proposals)
        .values({
          ...values,
          id: randomUUID(),
          status: "pending",
          actor: credential.roleId,
          authorName: credential.gitAuthor.name,
          authorEmail: credential.gitAuthor.email,
        })
        .returning()
        .get();
    },
    { behavior: "immediate" },
  );
}

/**
 * Roles whose pending proposals reached `maxPending`, for `/status`. Derived
 * on every read, so a decision frees the slot without any status update.
 */
export function rolesAtProposalCap(
  db: Database,
  maxPending = DEFAULT_MAX_PENDING_PROPOSALS,
): string[] {
  return db
    .select({ actor: proposals.actor })
    .from(proposals)
    .where(eq(proposals.status, "pending"))
    .groupBy(proposals.actor)
    .having(gte(count(), maxPending))
    .orderBy(asc(proposals.actor))
    .all()
    .map(({ actor }) => actor)
    .filter((roleId) => !isOwner({ roleId }));
}

export function listProposals(
  db: Database,
  status: ProposalStatus = "pending",
): Proposal[] {
  z.enum(proposalStatuses).parse(status);
  return db
    .select()
    .from(proposals)
    .where(eq(proposals.status, status))
    .orderBy(asc(proposals.createdAt), asc(proposals.id))
    .all();
}

export function getProposal(db: Database, id: string): Proposal {
  const row = db.select().from(proposals).where(eq(proposals.id, id)).get();
  if (!row) throw new DataError("NOT_FOUND", "Proposal was not found");
  return row;
}

/** Who decided a proposal and from where (#63), such as `owner` via `cli`. */
export interface Decider {
  by: string;
  via: string | null;
}

/**
 * An approved proposal makes the proposing agent's day "used" (#67), on the
 * day the owner approves it. The owner's own proposals never count, and a
 * metric failure never undoes an approval.
 */
function recordApproval(db: Database, actor: string, now: number): void {
  if (isOwner({ roleId: actor })) return;
  try {
    db.insert(usageEvents)
      .values({ kind: "proposal_approved", roleId: actor, at: now })
      .run();
  } catch {
    // The approval is in Git and SQLite; the metric is best effort.
  }
}

/** Moves a pending row to applied; the row update is the last step. */
function markApplied(
  db: Database,
  id: string,
  commitOid: string | null,
  { by, via }: Decider,
  now: number,
): Proposal | undefined {
  const row = db
    .update(proposals)
    .set({
      status: "applied",
      commitOid,
      decidedAt: now,
      decidedBy: by,
      decidedVia: via,
    })
    .where(and(eq(proposals.id, id), eq(proposals.status, "pending")))
    .returning()
    .get();
  if (row) recordApproval(db, row.actor, now);
  return row;
}

/** The text an approval writes: the owner's edit, or the proposal. */
function appliedText(row: Proposal): string {
  return row.appliedMarkdown ?? row.markdown;
}

/** What a genuine commit for this proposal must look like (T20). */
function target(row: Proposal): ProposalTarget {
  return {
    id: row.id,
    path: row.path,
    revision: revisionOf(appliedText(row)),
    fromPath: row.fromPath,
    author: { name: row.authorName, email: row.authorEmail },
  };
}

function revisionOf(markdown: string): string {
  return createHash("sha256")
    .update(Buffer.from(markdown, "utf8"))
    .digest("hex");
}

export type ProposalNotes = Pick<
  NotesStore,
  "writeWithCommit" | "findProposalCommits" | "move"
>;

/**
 * Applies a proposal for the owner. Git and SQLite share no transaction, so
 * the order is fixed (audit F8): record what will be written, check the base
 * revision and commit the note with a `Proposal-Id` trailer (one step under
 * the store lock), then mark the row applied. A crash in between leaves a
 * commit that `reconcileProposals` finds on the next boot; a retry finds it
 * too and does not write again.
 *
 * `markdown` replaces the proposed text when the owner edited it first. It
 * is saved on the row before the commit, so recovery knows what to look for;
 * the row keeps the agent's text as well, for audit.
 */
export async function approveProposal(
  db: Database,
  notes: ProposalNotes,
  id: string,
  decider: Decider,
  { markdown, now = Date.now() }: { markdown?: string; now?: number } = {},
): Promise<Proposal> {
  let row = getProposal(db, id);
  if (row.status === "applied") return row;
  if (row.status === "rejected")
    throw conflict("The proposal was rejected and cannot be applied");
  if (row.kind === "move" && markdown !== undefined) {
    throw new DataError(
      "VALIDATION_ERROR",
      "A move cannot be edited on approval; reject it and ask for a new one.",
    );
  }
  if (markdown !== undefined) {
    const model = parseModelNote(markdown);
    if (!model.ok) {
      throw new DataError(
        "VALIDATION_ERROR",
        `Invalid decision or principle front matter:\n${model.issues}`,
      );
    }
  }

  // A forged trailer is ignored here and cannot block the real write.
  const landed = (await notes.findProposalCommits([target(row)])).applied.get(
    id,
  );
  if (landed !== undefined) {
    return markApplied(db, id, landed.oid, decider, now) ?? getProposal(db, id);
  }
  if (markdown !== undefined && markdown !== appliedText(row)) {
    row =
      db
        .update(proposals)
        .set({ appliedMarkdown: markdown === row.markdown ? null : markdown })
        .where(and(eq(proposals.id, id), eq(proposals.status, "pending")))
        .returning()
        .get() ?? getProposal(db, id);
    if (row.status !== "pending") return row;
  }
  const author = { name: row.authorName, email: row.authorEmail };
  const trailers = [
    "",
    `${PROPOSAL_TRAILER}: ${id}`,
    `${APPROVED_BY_TRAILER}: ${decider.by}`,
    ...(decider.via ? [`${APPROVED_VIA_TRAILER}: ${decider.via}`] : []),
  ];
  let commitOid: string | null;
  try {
    if (row.fromPath !== null && row.baseRevision !== null) {
      ({ commitOid } = await notes.move(row.fromPath, row.path, {
        author,
        expectedRevision: row.baseRevision,
        message: [`Move ${row.fromPath} to ${row.path}`, ...trailers].join(
          "\n",
        ),
      }));
    } else {
      ({ commitOid } = await notes.writeWithCommit(row.path, appliedText(row), {
        author,
        expectedRevision: row.baseRevision,
        message: [`Apply proposal to ${row.path}`, ...trailers].join("\n"),
      }));
    }
  } catch (error) {
    if (error instanceof RevisionConflictError) {
      throw conflict(
        row.kind === "move"
          ? "The note changed, or a note now exists at the destination. Reject the move, or ask for a new one."
          : "The note changed after this proposal was made. Reject it, or ask for a new proposal against the current note.",
      );
    }
    throw error;
  }
  return markApplied(db, id, commitOid, decider, now) ?? getProposal(db, id);
}

/** Rejects a pending proposal. The row stays, with the reason, for audit. */
export function rejectProposal(
  db: Database,
  input: z.infer<typeof rejectSchema>,
  { by, via }: Decider,
  now = Date.now(),
): Proposal {
  const { id, reason } = rejectSchema.parse(input);
  const row = db
    .update(proposals)
    .set({
      status: "rejected",
      reason,
      decidedAt: now,
      decidedBy: by,
      decidedVia: via,
    })
    .where(and(eq(proposals.id, id), eq(proposals.status, "pending")))
    .returning()
    .get();
  if (row) return row;
  const existing = getProposal(db, id);
  throw conflict(`The proposal is already ${existing.status}`);
}

/**
 * Marks pending proposals applied when Git history already holds their
 * commit: the crash window between commit and row update (outbox pattern,
 * with Git history as the outbox). The genuine commit's trailers say who
 * approved it and from where. Returns how many rows it fixed and the
 * commits whose `Proposal-Id` trailer did not match (threat model T20).
 */
export async function reconcileProposals(
  db: Database,
  notes: Pick<NotesStore, "findProposalCommits">,
  now = Date.now(),
): Promise<{ fixed: number; suspicious: string[] }> {
  const pending = db
    .select()
    .from(proposals)
    .where(eq(proposals.status, "pending"))
    .all();
  const { applied, suspicious } = await notes.findProposalCommits(
    pending.map(target),
  );
  let fixed = 0;
  for (const [id, { oid, approvedBy, approvedVia }] of applied) {
    const decider = { by: approvedBy ?? RECONCILER, via: approvedVia ?? null };
    if (markApplied(db, id, oid, decider, now)) fixed += 1;
  }
  return { fixed, suspicious };
}

export const findBySourceSchema = z.strictObject({
  sources: z.array(z.string().trim().min(1).max(500)).min(1).max(200),
});

/**
 * The caller's own proposals with one of these sources, in any status, so a
 * repeated import skips what it already proposed (#64). Only rows the same
 * role created are returned: a token learns nothing about other proposals.
 */
export function findProposalsBySource(
  db: Database,
  actor: string,
  sources: readonly string[],
): Pick<Proposal, "id" | "source" | "status" | "path">[] {
  return db
    .select({
      id: proposals.id,
      source: proposals.source,
      status: proposals.status,
      path: proposals.path,
    })
    .from(proposals)
    .where(
      and(eq(proposals.actor, actor), inArray(proposals.source, [...sources])),
    )
    .orderBy(asc(proposals.createdAt), asc(proposals.id))
    .all();
}
