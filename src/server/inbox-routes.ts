/**
 * The owner's inbox (#63): list, approve and reject proposals over plain
 * HTTP, behind the owner-only `memory:approve` scope. This is deliberately
 * not MCP: no agent tool can reach approval, for any token (#62 rule 1).
 */
import type {
  FastifyBaseLogger,
  FastifyInstance,
  onRequestHookHandler,
} from "fastify";
import { z } from "zod";
import type { Credential } from "./auth/credentials.js";
import type { Database } from "./data/db.js";
import { proposalStatuses } from "./data/schema/proposals.js";
import { DataError } from "./data/shared.js";
import {
  type NotesStore,
  RevisionConflictError,
  SyncPausedError,
} from "./notes/index.js";
import { isMissing } from "./notes/paths.js";
import {
  approveProposal,
  getProposal,
  listProposals,
  type Proposal,
  type ProposalNotes,
  rejectProposal,
} from "./proposals.js";

/** Where an inbox decision comes from; the web app adds its own later. */
export const INBOX_VIA = "cli";

export type InboxNotes = ProposalNotes & Pick<NotesStore, "read">;

const idParams = z.strictObject({ id: z.uuid() });
const listQuery = z.strictObject({
  status: z.enum(proposalStatuses).default("pending"),
});
const approveBody = z
  .strictObject({ markdown: z.string().max(1_000_000).optional() })
  .default({});
const rejectBody = z.strictObject({
  reason: z.string().trim().min(1).max(1000),
});

const httpStatus: Record<DataError["code"], number> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CONFLICT: 409,
  VALIDATION_ERROR: 400,
  BUSY: 503,
  UNAVAILABLE: 503,
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new DataError("VALIDATION_ERROR", z.prettifyError(parsed.error));
  return parsed.data;
}

function iso(at: number | null) {
  return at === null ? null : new Date(at).toISOString();
}

/**
 * A proposal with the note it would change, for a readable diff. For a move
 * (ADR-0020) that is the source, whose revision the move was made against.
 */
async function present(notes: InboxNotes, row: Proposal) {
  const current = await notes
    .read(row.fromPath ?? row.path)
    .catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
  return {
    id: row.id,
    kind: row.kind,
    path: row.path,
    fromPath: row.fromPath,
    status: row.status,
    actor: row.actor,
    source: row.source,
    createdAt: iso(row.createdAt),
    decidedAt: iso(row.decidedAt),
    decidedBy: row.decidedBy,
    decidedVia: row.decidedVia,
    reason: row.reason,
    commitOid: row.commitOid,
    baseRevision: row.baseRevision,
    markdown: row.markdown,
    current: current && { markdown: current.content, hash: current.revision },
    /** The note changed since the proposal; approving it fails. */
    stale:
      row.status === "pending" &&
      (current?.revision ?? null) !== row.baseRevision,
  };
}

export function registerInboxRoutes(
  app: FastifyInstance,
  {
    db,
    notes,
    authorize,
  }: {
    db: Database;
    notes: InboxNotes;
    authorize: onRequestHookHandler;
  },
) {
  const decider = (credential: Credential) => ({
    by: credential.roleId,
    via: INBOX_VIA,
  });

  function errorHandler(
    this: unknown,
    error: unknown,
    request: { log: FastifyBaseLogger },
    reply: { code(status: number): { send(body: unknown): unknown } },
  ) {
    if (error instanceof DataError) {
      return reply
        .code(httpStatus[error.code])
        .send({ code: error.code, message: error.message });
    }
    if (error instanceof RevisionConflictError) {
      return reply.code(409).send({
        code: "CONFLICT",
        message: "The note changed. Try again.",
      });
    }
    if (error instanceof SyncPausedError) {
      return reply
        .code(409)
        .send({ code: "SYNC_PAUSED", message: error.message });
    }
    const status = (error as { statusCode?: number })?.statusCode;
    if (status && status >= 400 && status < 500) {
      return reply
        .code(status)
        .send({ code: "VALIDATION_ERROR", message: "Invalid request" });
    }
    request.log.error(
      { errorType: (error as Error)?.name },
      "Inbox request failed",
    );
    return reply.code(503).send({
      code: "UNAVAILABLE",
      message: "The operation failed. Check service status or try again.",
    });
  }

  const route = { onRequest: authorize, errorHandler };

  app.get("/proposals", route, async (request) => {
    const { status } = parse(listQuery, request.query ?? {});
    const items = [];
    for (const row of listProposals(db, status)) {
      items.push(await present(notes, row));
    }
    return { items };
  });

  app.get("/proposals/:id", route, async (request) => {
    const { id } = parse(idParams, request.params);
    const row = getProposal(db, id);
    return present(notes, row);
  });

  app.post("/proposals/:id/approve", route, async (request) => {
    const { id } = parse(idParams, request.params);
    const { markdown } = parse(approveBody, request.body ?? undefined);
    const credential = request.getDecorator<Credential>("credential");
    const row = await approveProposal(db, notes, id, decider(credential), {
      ...(markdown !== undefined && { markdown }),
    });
    return present(notes, row);
  });

  app.post("/proposals/:id/reject", route, async (request) => {
    const { id } = parse(idParams, request.params);
    const { reason } = parse(rejectBody, request.body);
    const credential = request.getDecorator<Credential>("credential");
    const row = rejectProposal(db, { id, reason }, decider(credential));
    return present(notes, row);
  });
}
