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
import { DataError, parseInput } from "../server/data/shared.js";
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
import type { NotesStore } from "../server/notes/index.js";
import type { StatusSnapshot } from "../server/status.js";
import {
  notesListSchema,
  notesReadSchema,
  notesSearchSchema,
  notesWriteSchema,
} from "./note-inputs.js";

export interface ToolDependencies {
  db: Database;
  notes: NotesStore | undefined;
  getStatus: () => StatusSnapshot & { version: string; uptime: number };
}

export function tool<Input>(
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

const noArguments = z.strictObject({});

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
  function notesStore(): NotesStore {
    if (!notes) throw new DataError("UNAVAILABLE", "Notes are not configured");
    return notes;
  }
  return new Map(
    Object.entries({
      notes_list: tool(
        "notes:read",
        "List Markdown note paths",
        notesListSchema,
        async ({ prefix, cursor, limit }, { notesVisible }) => {
          const after = decodeNoteCursor(cursor, prefix);
          const paths = (await notesStore().list(prefix, notesVisible)).filter(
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
        notesReadSchema,
        async ({ path }, { notesVisible }) => {
          const note = await notesStore().read(path, notesVisible);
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
        notesSearchSchema,
        async ({ query, limit }, { notesVisible }) => {
          const matches = await notesStore().search(
            query,
            limit + 1,
            notesVisible,
          );
          return {
            items: matches.slice(0, limit),
            truncated: matches.length > limit,
          };
        },
      ),
      notes_write: tool(
        "notes:write",
        "Write a note using its current hash, or null to create it",
        notesWriteSchema,
        async (
          { path, markdown, expectedHash },
          { gitAuthor, notesVisible },
        ) => {
          const note = await notesStore().writeWithCommit(path, markdown, {
            author: gitAuthor,
            expectedRevision: expectedHash,
            visible: notesVisible,
          });
          return {
            path: note.path,
            hash: note.revision,
            commitOid: note.commitOid,
          };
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
        "notes:sync",
        "Retry notes sync after a conflict and return service status",
        noArguments,
        async () => {
          await notesStore().resume();
          return { ...getStatus() };
        },
      ),
    }),
  );
}
