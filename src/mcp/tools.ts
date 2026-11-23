import { ToolSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Credential, Scope } from "../server/auth/credentials.js";
import type { Database } from "../server/data/db.js";
import {
  createProject,
  createProjectSchema,
  getProject,
  getProjectSchema,
  listProjects,
  listProjectsSchema,
  updateProject,
  updateProjectSchema,
} from "../server/data/projects.js";
import { DataError, pagingShape, parseInput } from "../server/data/shared.js";
import {
  createTask,
  createTaskSchema,
  getTask,
  getTaskSchema,
  listTasks,
  listTasksSchema,
  updateTask,
  updateTaskSchema,
} from "../server/data/tasks.js";
import { type NotesStore, SyncPausedError } from "../server/notes/index.js";
import type { StatusSnapshot } from "../server/status.js";

export interface ToolDependencies {
  db: Database;
  notes: NotesStore;
  getStatus: () => StatusSnapshot & { version: string; uptime: number };
}

function tool<Input>(
  scope: Scope,
  description: string,
  schema: z.ZodType<Input>,
  execute: (
    input: Input,
    credential: Credential,
  ) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  const inputSchema = ToolSchema.shape.inputSchema.parse(
    z.toJSONSchema(schema, { io: "input" }),
  );
  return {
    scope,
    description,
    inputSchema,
    execute: (input: unknown, credential: Credential) =>
      execute(parseInput(schema, input), credential),
  };
}

const notePath = z.string().min(1).max(4096);
const noteRevision = z.string().regex(/^[0-9a-f]{64}$/);
const noArguments = z.strictObject({});

const notesPaging = z.strictObject({
  ...pagingShape,
  prefix: z.string().max(4096).default(""),
  cursor: z.string().min(1).max(131_072).optional(),
});

function decodeNoteCursor(cursor: string | undefined, prefix: string) {
  if (!cursor) return "";
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") === cursor) {
      const parsed = z
        .tuple([z.string(), z.string()])
        .safeParse(JSON.parse(bytes.toString("utf8")));
      if (parsed.success && parsed.data[0] === prefix) return parsed.data[1];
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new DataError(
    "VALIDATION_ERROR",
    "Cursor must match the requested list and filters",
  );
}

export function createTools({ db, notes, getStatus }: ToolDependencies) {
  return new Map(
    Object.entries({
      notes_list: tool(
        "notes:read",
        "List Markdown note paths",
        notesPaging,
        async ({ prefix, cursor, limit }) => {
          const after = decodeNoteCursor(cursor, prefix);
          const paths = (await notes.list(prefix)).filter(
            (path) => path > after,
          );
          const page = paths.slice(0, limit);
          return {
            items: page.map((path) => ({ path })),
            nextCursor:
              paths.length > limit
                ? Buffer.from(JSON.stringify([prefix, page.at(-1)])).toString(
                    "base64url",
                  )
                : null,
          };
        },
      ),
      notes_read: tool(
        "notes:read",
        "Read a note and its content hash",
        z.strictObject({ path: notePath }),
        async ({ path }) => {
          const note = await notes.read(path);
          return {
            path: note.path,
            markdown: note.content,
            hash: note.revision,
          };
        },
      ),
      notes_search: tool(
        "notes:read",
        "Search note contents for a literal query",
        z.strictObject({
          query: z.string().trim().min(1).max(500),
          limit: pagingShape.limit,
        }),
        async ({ query, limit }) => ({
          items: await notes.search(query, limit),
        }),
      ),
      notes_write: tool(
        "notes:write",
        "Write a note using its current hash, or null to create it",
        z.strictObject({
          path: notePath,
          markdown: z.string(),
          expectedRevision: noteRevision.nullable(),
        }),
        async ({ path, markdown, expectedRevision }, { gitAuthor }) => {
          const note = await notes.writeWithCommit(path, markdown, {
            author: gitAuthor,
            expectedRevision,
          });
          return {
            path: note.path,
            hash: note.revision,
            commitOid: note.commitOid,
          };
        },
      ),
      notes_delete: tool(
        "notes:write",
        "Delete a note using its current hash",
        z.strictObject({ path: notePath, expectedRevision: noteRevision }),
        async ({ path, expectedRevision }, { gitAuthor }) => {
          await notes.delete(path, { author: gitAuthor, expectedRevision });
          return { deleted: true };
        },
      ),
      projects_list: tool(
        "projects:read",
        "List projects",
        listProjectsSchema,
        (input) => listProjects(db, input),
      ),
      projects_get: tool(
        "projects:read",
        "Get a project by ID",
        getProjectSchema,
        (input) => getProject(db, input),
      ),
      projects_create: tool(
        "projects:write",
        "Create a project",
        createProjectSchema,
        (input) => createProject(db, input),
      ),
      projects_update: tool(
        "projects:write",
        "Update a project using its current revision",
        updateProjectSchema,
        (input) => updateProject(db, input),
      ),
      tasks_list: tool("tasks:read", "List tasks", listTasksSchema, (input) =>
        listTasks(db, input),
      ),
      tasks_get: tool(
        "tasks:read",
        "Get a task by ID",
        getTaskSchema,
        (input) => getTask(db, input),
      ),
      tasks_create: tool(
        "tasks:write",
        "Create a task",
        createTaskSchema,
        (input) => createTask(db, input),
      ),
      tasks_update: tool(
        "tasks:write",
        "Update a task using its current revision",
        updateTaskSchema,
        (input) => updateTask(db, input),
      ),
      status_get: tool(
        "status:read",
        "Get the service status",
        noArguments,
        () => ({ ...getStatus() }),
      ),
      notes_sync_resume: tool(
        "sync:admin",
        "Resume notes sync and try syncing now",
        noArguments,
        async () => {
          notes.resume();
          const { status, lastSuccessAt } = await notes.syncOnce();
          if (status === "conflict") throw new SyncPausedError();
          if (status === "error" || status === "blocked")
            throw new Error("Notes sync failed");
          return { status, lastSuccessAt };
        },
      ),
    }),
  );
}
