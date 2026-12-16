import {
  createMoveProposal,
  createProposal,
  findBySourceSchema,
  findProposalsBySource,
  moveSchema,
  proposeSchema,
} from "../server/proposals.js";
import {
  notesView,
  read,
  type ToolDependencies,
  type ToolMap,
  tool,
  write,
} from "./tools.js";

/**
 * Agents propose; only the owner approves, outside MCP (#62, #63). There is
 * deliberately no approve or reject tool here, for any scope.
 */
export function createProposalTools({
  db,
  notes,
  maxPendingProposals,
}: ToolDependencies): ToolMap {
  return new Map(
    Object.entries({
      memory_propose: tool(
        "memory:propose",
        "Propose a memory",
        write({ destructive: false, idempotent: false }),
        "Propose a decision or principle the user just made, or a change that notes_write refused with FORBIDDEN, for the user to approve. Do not use it for ordinary notes your token may write: save those with notes_write or notes_append. Nothing changes until the user approves it; say in one line that it is pending and carry on. Pass the hash from notes_read as expectedHash, or null for a new note; on a CONFLICT about the hash, read the note again and retry. A CONFLICT about too many pending proposals means the user must decide them with sb inbox first; do not retry. Say in source where the proposal comes from, such as the repository and task.",
        proposeSchema,
        async (input, credential) => {
          const row = await createProposal(
            db,
            notesView(notes, credential),
            credential,
            input,
            { maxPending: maxPendingProposals },
          );
          return {
            id: row.id,
            status: row.status,
            kind: row.kind,
            path: row.path,
          };
        },
      ),
      notes_move: tool(
        "memory:propose",
        "Propose a note move",
        write({ destructive: false, idempotent: false }),
        "Propose moving or renaming a note, for the user to approve; nothing changes until they do. The move is one Git commit with the content unchanged, so the note keeps its history; links to the old path are not updated. To archive a note, move it to the vault's archive folder (see the vault's conventions note). Pass the hash from notes_read as expectedHash. Fails with CONFLICT if the note changed or a note you can see already exists at the destination, and VALIDATION_ERROR if only letter case changes. Moving a note can change who may read it, so say why in source.",
        moveSchema,
        async (input, credential) => {
          const row = await createMoveProposal(
            db,
            notesView(notes, credential),
            credential,
            input,
            { maxPending: maxPendingProposals },
          );
          return {
            id: row.id,
            status: row.status,
            kind: row.kind,
            path: row.path,
            fromPath: row.fromPath,
          };
        },
      ),
      // Read-only and limited to the caller's own rows, so `sb model import`
      // can skip what it already proposed without the owner's inbox (#64).
      memory_proposals_find: tool(
        "memory:propose",
        "Find my proposals",
        read,
        "Find proposals your token already made with one of the given source values, in any status. Use it before proposing again from the same source, so a repeated import creates no duplicates.",
        findBySourceSchema,
        ({ sources }, credential) => ({
          proposals: findProposalsBySource(db, credential.roleId, sources),
        }),
      ),
    }),
  );
}
