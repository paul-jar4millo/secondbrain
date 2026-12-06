import {
  createProposal,
  findBySourceSchema,
  findProposalsBySource,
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
        "Propose a new or changed note, such as a decision or principle the user just made, for the user to approve. Nothing changes until they approve it. Pass the hash from notes_read as expectedHash, or null for a new note; on a CONFLICT about the hash, read the note again and retry. A CONFLICT about too many pending proposals means the user must decide them with sb inbox first; do not retry. Say in source where the proposal comes from, such as the repository and task. Use it for notes your token may not write directly.",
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
