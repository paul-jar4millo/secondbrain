import {
  type ToolAnnotations,
  ToolSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  type Credential,
  isOwner,
  type Scope,
} from "../server/auth/credentials.js";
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
import { renderBrief } from "../server/model/brief.js";
import { parseModelNote } from "../server/model/notes.js";
import type { NotesView, ScopedNotes } from "../server/notes/index.js";
import type { StatusRegistry, StatusSnapshot } from "../server/status.js";
import {
  checkinSchema,
  recordCheckin,
  type UsageRecorder,
} from "../server/usage.js";
import { BRIEF_GET_CHARS, loadModel } from "./brief.js";
import {
  briefGetSchema,
  notesAppendSchema,
  notesListSchema,
  notesReadSchema,
  notesSearchSchema,
  notesWriteSchema,
} from "./note-inputs.js";

export interface ToolDependencies {
  db: Database;
  notes: ScopedNotes | undefined;
  getStatus: (
    caller: Credential,
  ) => Promise<StatusSnapshot & { version: string; uptime: number }>;
  registry?: StatusRegistry;
  /** Logs agent lookups for the usage metric (#67). */
  usage?: UsageRecorder;
  /** Pending proposals one role may have (#137); a default when unset. */
  maxPendingProposals?: number;
}

/** Hints for clients (MCP tool annotations): reads change nothing. */
export const read: ToolAnnotations = Object.freeze({
  readOnlyHint: true,
  openWorldHint: false,
});

/**
 * Hints for a write. `destructive`: it can replace or end existing data.
 * `idempotent`: repeating the same call has no further effect (a revision
 * check or an idempotency key makes the retry a no-op or a conflict).
 */
export function write(hints: {
  destructive: boolean;
  idempotent: boolean;
}): ToolAnnotations {
  return Object.freeze({
    readOnlyHint: false,
    destructiveHint: hints.destructive,
    idempotentHint: hints.idempotent,
    openWorldHint: false,
  });
}

/**
 * One MCP tool. `title` is the human name clients show ("List notes"); it is
 * sent as the tool's `title` and, for clients on the 2025-03-26 protocol, as
 * `annotations.title`.
 */
export function tool<Input>(
  scope: Scope,
  title: string,
  annotations: ToolAnnotations,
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
    title,
    annotations: Object.freeze({ ...annotations, title }),
    description,
    inputSchema,
    execute: (input: unknown, credential: Credential) =>
      execute(parseInput(schema, input), credential),
  };
}

const noArguments = z.strictObject({});

const notePosition = z.tuple([z.string()]);

/** Tools by name, in the order clients list them. */
export type ToolMap = Map<string, ReturnType<typeof tool>>;

function configuredNotes(notes: ScopedNotes | undefined): ScopedNotes {
  if (!notes) throw new DataError("UNAVAILABLE", "Notes are not configured");
  return notes;
}

/** The notes this credential may see and write; never unfiltered access. */
export function notesView(
  notes: ScopedNotes | undefined,
  { notesVisible, notesProposeOnly }: Credential,
): NotesView {
  return configuredNotes(notes).view(notesVisible, notesProposeOnly);
}

/**
 * Strict on write: an invalid decision or principle never reaches the vault
 * through the server. Only the owner changes the model (ADR-0008): an active
 * decision or principle reaches every session's instructions, so an agent may
 * not create, change or retire one. Drafts are allowed. `current` is the note
 * before the change, or `null` for a new note.
 */
function checkModelChange(
  markdown: string,
  current: string | null,
  credential: Credential,
): void {
  const model = parseModelNote(markdown);
  if (!model.ok) {
    throw new DataError(
      "VALIDATION_ERROR",
      `Invalid decision or principle front matter:\n${model.issues}`,
    );
  }
  if (isOwner(credential)) return;
  const before = current === null ? null : parseModelNote(current);
  if (
    model.note?.status === "active" ||
    (before?.ok && before.note?.status === "active")
  ) {
    throw new DataError(
      "FORBIDDEN",
      "Only the owner can create, change or retire an active decision or principle. Send it with memory_propose for the owner to approve, or write it with status: draft.",
    );
  }
}

/** Notes and the model of the owner: decisions and principles (core). */
export function createNoteTools({
  notes,
  registry,
  usage,
}: ToolDependencies): ToolMap {
  /** The notes this credential may see; tools never get unfiltered access. */
  function notesFor(credential: Credential): NotesView {
    return notesView(notes, credential);
  }
  return new Map(
    Object.entries({
      notes_list: tool(
        "notes:read",
        "List notes",
        read,
        "List note paths under a folder prefix, in path order, one page at a time. Pass nextCursor back to get the next page. Notes your token may not see are left out.",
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
        "Read a note",
        read,
        "Read one Markdown note by path. Returns its content and hash; pass the hash to notes_write as expectedHash to edit it. A note your token may not see returns NOT_FOUND.",
        notesReadSchema,
        async ({ path }, credential) => {
          const note = await notesFor(credential).read(path);
          usage?.record("notes_read", credential);
          return {
            path: note.path,
            markdown: note.content,
            hash: note.revision,
          };
        },
      ),
      notes_search: tool(
        "notes:read",
        "Search notes",
        read,
        "Find notes that contain every word of the query, best matches first. Words also match as prefixes and ignore case and accents. Returns paths and short excerpts; read a note with notes_read for its full content.",
        notesSearchSchema,
        async ({ query, limit }, credential) => {
          const matches = await notesFor(credential).search(query, limit + 1);
          usage?.record("notes_search", credential);
          return {
            items: matches.slice(0, limit),
            truncated: matches.length > limit,
          };
        },
      ),
      notes_write: tool(
        "notes:write",
        "Write a note",
        write({ destructive: true, idempotent: true }),
        "Create or replace a note and commit it with your role as author. Use it, or notes_append, when the user asks you to save something: ordinary notes need no approval. If it fails with FORBIDDEN, send the change with memory_propose instead. Pass the hash from notes_read as expectedHash, or null to create a new note. On CONFLICT, read the note again, merge your change, and retry. A note with type: decision or type: principle must have status, tags, updated (YYYY-MM-DD) and a one-line decision or principle, or the write fails with VALIDATION_ERROR naming the field. Only the user can make such a note active: propose it with memory_propose, or write it with status: draft.",
        notesWriteSchema,
        async ({ path, markdown, expectedHash }, credential) => {
          const current = isOwner(credential)
            ? null
            : await notesFor(credential)
                .read(path)
                .then(({ content }) => content)
                .catch((error: unknown) => {
                  // A new note has no current version; any other failure
                  // must stop the write (fail closed).
                  if ((error as { code?: unknown })?.code === "ENOENT")
                    return null;
                  throw error;
                });
          checkModelChange(markdown, current, credential);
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
      notes_append: tool(
        "notes:write",
        "Append to a note",
        write({ destructive: false, idempotent: false }),
        "Add text to the end of a note, or create the note, and commit it with your role as author. Send only the new text: no hash is needed, the server adds it to the latest version, and a newline is added first if the note lacks one. Use it for logs and lists that only grow, instead of rewriting the whole note with notes_write. Each call adds the text again, so do not retry a call that succeeded. Rules for decision and principle notes are the same as for notes_write.",
        notesAppendSchema,
        async ({ path, text }, credential) => {
          const note = await notesFor(credential).appendWithCommit(path, text, {
            author: credential.gitAuthor,
            check: (next, previous) =>
              checkModelChange(next, previous, credential),
          });
          return {
            path: note.path,
            hash: note.revision,
            commitOid: note.commitOid,
          };
        },
      ),
      brief_get: tool(
        "notes:read",
        "Get the user's model",
        read,
        "Get the user's model: the principles they follow and the decisions they made, newest first, each with its note path. Filter by tags or by a text query; read a note with notes_read to see its reasons. Also lists model notes with invalid front matter, which are left out.",
        briefGetSchema,
        async ({ tags, query }, credential) => {
          const model = await loadModel(
            notesFor(credential),
            credential,
            registry,
          );
          const brief = renderBrief(model, {
            maxChars: BRIEF_GET_CHARS,
            withPaths: true,
            ...(tags && { tags }),
            ...(query && { query }),
          });
          // Unfiltered, it is what a session-start hook fetches on every
          // session, so it counts like the brief in the instructions.
          usage?.record(
            tags || query ? "brief_get" : "session_brief",
            credential,
          );
          return {
            brief: brief.markdown,
            included: brief.included,
            omitted: brief.omitted,
            invalidPaths: model.invalidPaths,
          };
        },
      ),
    }),
  );
}

export function createProjectTools({ db }: ToolDependencies): ToolMap {
  return new Map(
    Object.entries({
      projects_list: tool(
        "projects:read",
        "List projects",
        read,
        "List projects, optionally filtered by status, one page at a time. Pass nextCursor back to get the next page.",
        listProjectsSchema,
        (input) => listProjects(db, input),
      ),
      projects_get: tool(
        "projects:read",
        "Get a project",
        read,
        "Get one project by ID, including its current revision for projects_update.",
        getProjectSchema,
        (input) => getProject(db, input),
      ),
      projects_create: tool(
        "projects:write",
        "Create a project",
        write({ destructive: false, idempotent: false }),
        "Create a project. Each call creates a new one, so do not retry a call that may have succeeded; list projects first.",
        createProjectSchema,
        (input) => createProject(db, input),
      ),
      projects_update: tool(
        "projects:write",
        "Update a project",
        write({ destructive: true, idempotent: true }),
        "Update a project. Pass its current revision from projects_get or projects_list; on CONFLICT, get it again and retry.",
        updateProjectSchema,
        (input) => updateProject(db, input),
      ),
    }),
  );
}

export function createTaskTools({ db }: ToolDependencies): ToolMap {
  return new Map(
    Object.entries({
      tasks_list: tool(
        "tasks:read",
        "List tasks",
        read,
        "List tasks, optionally filtered, one page at a time. Pass nextCursor back to get the next page.",
        listTasksSchema,
        (input) => listTasks(db, input),
      ),
      tasks_get: tool(
        "tasks:read",
        "Get a task",
        read,
        "Get one task by ID, including its current revision for tasks_update.",
        getTaskSchema,
        (input) => getTask(db, input),
      ),
      tasks_create: tool(
        "tasks:write",
        "Create a task",
        write({ destructive: false, idempotent: false }),
        "Create a task. Each call creates a new one, so do not retry a call that may have succeeded; list tasks first.",
        createTaskSchema,
        (input) => createTask(db, input),
      ),
      tasks_update: tool(
        "tasks:write",
        "Update a task",
        write({ destructive: true, idempotent: true }),
        "Update a task, for example to complete it. Pass its current revision from tasks_get or tasks_list; on CONFLICT, get it again and retry.",
        updateTaskSchema,
        (input) => updateTask(db, input),
      ),
    }),
  );
}

/** Service health, the weekly check-in and sync control (core). */
export function createStatusTools({
  db,
  notes,
  getStatus,
}: ToolDependencies): ToolMap {
  return new Map(
    Object.entries({
      status_get: tool(
        "status:read",
        "Get service status",
        read,
        "Get service health: notes sync, storage and version. Call it when another tool fails with UNAVAILABLE or SYNC_PAUSED.",
        noArguments,
        async (_input, credential) => ({ ...(await getStatus(credential)) }),
      ),
      checkin_record: tool(
        "checkin:write",
        "Record the weekly check-in",
        write({ destructive: false, idempotent: false }),
        'Record the owner\'s weekly answer to "did my agents decide my way?", from 1 (not at all) to 5 (always). Owner only; never call it on your own initiative.',
        checkinSchema,
        ({ score }) => recordCheckin(db, score),
      ),
      notes_sync_resume: tool(
        "notes:sync",
        "Resume notes sync",
        write({ destructive: false, idempotent: true }),
        "Retry notes sync after the owner resolved a Git conflict, and return service status. Owner only.",
        noArguments,
        async (_input, credential) => {
          await configuredNotes(notes).resume();
          return { ...(await getStatus(credential)) };
        },
      ),
    }),
  );
}

/** Every tool except finance, in listing order. */
export function createTools(dependencies: ToolDependencies): ToolMap {
  return new Map([
    ...createNoteTools(dependencies),
    ...createProjectTools(dependencies),
    ...createTaskTools(dependencies),
    ...createStatusTools(dependencies),
  ]);
}
