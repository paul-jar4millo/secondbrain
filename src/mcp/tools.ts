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
import {
  DataError,
  decodeCursorParts,
  encodeCursor,
  parseInput,
} from "../server/data/shared.js";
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
import type { NotesView, ScopedNotes } from "../server/notes/index.js";
import type { StatusSnapshot } from "../server/status.js";
import {
  notesListSchema,
  notesReadSchema,
  notesSearchSchema,
  notesWriteSchema,
} from "./note-inputs.js";

export interface ToolDependencies {
  db: Database;
  notes: ScopedNotes | undefined;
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

const notePosition = z.tuple([z.string()]);

export function createTools({ db, notes, getStatus }: ToolDependencies) {
  function configuredNotes(): ScopedNotes {
    if (!notes) throw new DataError("UNAVAILABLE", "Notes are not configured");
    return notes;
  }
  /** The notes this credential may see; tools never get unfiltered access. */
  function notesFor({ notesVisible }: Credential): NotesView {
    return configuredNotes().view(notesVisible);
  }
  return new Map(
    Object.entries({
      notes_list: tool(
        "notes:read",
        "List Markdown note paths",
        notesListSchema,
        async ({ prefix, cursor, limit }, credential) => {
          // An empty cursor means the first page, as before the shared codec.
          const [after] = decodeCursorParts(
            cursor || undefined,
            prefix,
            notePosition,
          ) ?? [""];
          const paths = (await notesFor(credential).list(prefix)).filter(
            (path) => path > after,
          );
          const page = paths.slice(0, limit);
          return {
            items: page.map((path) => ({ path })),
            nextCursor:
              paths.length > limit ? encodeCursor(prefix, page.at(-1)) : null,
          };
        },
      ),
      notes_read: tool(
        "notes:read",
        "Read a note and its content hash",
        notesReadSchema,
        async ({ path }, credential) => {
          const note = await notesFor(credential).read(path);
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
        async ({ query, limit }, credential) => {
          const matches = await notesFor(credential).search(query, limit + 1);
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
        async ({ path, markdown, expectedHash }, credential) => {
          const note = await notesFor(credential).writeWithCommit(
            path,
            markdown,
            { author: credential.gitAuthor, expectedRevision: expectedHash },
          );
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
          await configuredNotes().resume();
          return { ...getStatus() };
        },
      ),
    }),
  );
}
