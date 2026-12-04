import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { instructionsFor } from "../../src/mcp/brief.js";
import type { Credential } from "../../src/server/auth/credentials.js";
import { parseModelNote } from "../../src/server/model/notes.js";
import { NotesStore } from "../../src/server/notes/index.js";
import type { Case } from "./eval.js";
import type { Task } from "./tasks.js";

const exec = promisify(execFile);
const identity = { name: "Brief Eval", email: "eval@example.invalid" };

const owner: Credential = {
  roleId: "owner",
  scopes: new Set(["notes:read"]),
  gitAuthor: identity,
  notesVisible: () => true,
};

/**
 * Copies the synthetic fixture vault into a temporary Git checkout and
 * builds the connect-time MCP instructions through the product code
 * (`instructionsFor` over a `NotesStore`), so the eval tests the real brief.
 */
export async function fixtureInstructions(vaultDir: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "secondbrain-brief-eval-"));
  try {
    await cp(vaultDir, root, { recursive: true });
    const git = (...args: string[]) =>
      exec(
        "git",
        [
          "-c",
          `user.name=${identity.name}`,
          "-c",
          `user.email=${identity.email}`,
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: root },
      );
    await git("init", "--quiet", "--initial-branch=main");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "Fixture vault");
    const store = await NotesStore.open({ root, committer: identity });
    const errors: unknown[] = [];
    const logger = { error: (...args: unknown[]) => errors.push(args) };
    try {
      const instructions = await instructionsFor(
        owner,
        store,
        logger as unknown as Parameters<typeof instructionsFor>[2],
      );
      // instructionsFor never throws: it falls back to the usage text alone.
      if (!instructions?.includes("The user's model:") || errors.length > 0)
        throw new Error("Could not build the brief from the fixture vault");
      return instructions;
    } finally {
      store.stop();
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Each task with the decision text read from its fixture note. */
export async function loadCases(
  vaultDir: string,
  tasks: readonly Task[],
): Promise<Case[]> {
  return Promise.all(
    tasks.map(async (task) => {
      const parsed = parseModelNote(
        await readFile(join(vaultDir, task.note), "utf8"),
      );
      if (!parsed.ok || !parsed.note || parsed.note.status !== "active")
        throw new Error(`${task.note} is not an active model note`);
      return { ...task, decision: parsed.note.statement };
    }),
  );
}
