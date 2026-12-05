import { createProposal, proposeSchema } from "../server/proposals.js";
import {
  notesView,
  type ToolDependencies,
  type ToolMap,
  tool,
  write,
} from "./tools.js";

/**
 * Agents propose; only the owner approves, outside MCP (#62, #63). There is
 * deliberately no approve or reject tool here, for any scope.
 */
export function createProposalTools({ db, notes }: ToolDependencies): ToolMap {
  return new Map(
    Object.entries({
      memory_propose: tool(
        "memory:propose",
        write({ destructive: false, idempotent: false }),
        "Propose a new or changed note, such as a decision or principle the user just made, for the user to approve. Nothing changes until they approve it. Pass the hash from notes_read as expectedHash, or null for a new note; on CONFLICT, read the note again and retry. Say in source where the proposal comes from, such as the repository and task. Use it for notes your token may not write directly.",
        proposeSchema,
        async (input, credential) => {
          const row = await createProposal(
            db,
            notesView(notes, credential),
            credential,
            input,
          );
          return {
            id: row.id,
            status: row.status,
            kind: row.kind,
            path: row.path,
          };
        },
      ),
    }),
  );
}
