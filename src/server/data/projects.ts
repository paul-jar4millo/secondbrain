import { and, eq, getTableColumns, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "./db.js";
import { projectStatuses, projects } from "./schema/projects.js";
import {
  DataError,
  decodeCursor,
  getByIdSchema,
  hasDefinedFields,
  idSchema,
  makePage,
  pagingShape,
  parseInput,
  titleSchema,
} from "./shared.js";

export const createProjectSchema = z.strictObject({
  title: titleSchema,
  bodyMd: z.string().optional(),
});

export const getProjectSchema = getByIdSchema;
export const listProjectsSchema = z.strictObject({
  ...pagingShape,
  status: z.enum(projectStatuses).optional(),
});

export const updateProjectSchema = z.strictObject({
  id: idSchema,
  expectedRevision: idSchema,
  patch: createProjectSchema
    .partial()
    .extend({
      status: z.enum(projectStatuses).optional(),
    })
    .refine(hasDefinedFields, "Project patch must include at least one field"),
});

// legacy_id only links offline imports to old vault notes; it stays internal.
const { legacyId: _legacyId, ...projectColumns } = getTableColumns(projects);

export type Project = Omit<typeof projects.$inferSelect, "legacyId">;

export function createProject(db: Database, input: unknown): Project {
  const { title, bodyMd = "" } = parseInput(createProjectSchema, input);
  const now = Date.now();
  return db
    .insert(projects)
    .values({ title, bodyMd, createdAt: now, updatedAt: now })
    .returning(projectColumns)
    .get();
}

export function getProject(db: Database, input: unknown): Project {
  const { id } = parseInput(getProjectSchema, input);
  const project = db
    .select(projectColumns)
    .from(projects)
    .where(eq(projects.id, id))
    .get();
  if (!project) throw new DataError("NOT_FOUND", `Project ${id} was not found`);
  return project;
}

export function listProjects(db: Database, input: unknown = {}) {
  const { cursor, limit, status } = parseInput(listProjectsSchema, input);
  const scope = JSON.stringify(["projects", status]);
  const rows = db
    .select(projectColumns)
    .from(projects)
    .where(
      and(
        gt(projects.id, decodeCursor(cursor, scope)?.id ?? 0),
        status === undefined ? undefined : eq(projects.status, status),
      ),
    )
    .orderBy(projects.id)
    .limit(limit + 1)
    .all();
  return makePage(rows, limit, scope);
}

export function updateProject(db: Database, input: unknown): Project {
  const { id, expectedRevision, patch } = parseInput(
    updateProjectSchema,
    input,
  );
  return db.transaction(
    (tx) => {
      const updated = tx
        .update(projects)
        .set({
          ...patch,
          updatedAt: Date.now(),
          revision: sql`${projects.revision} + 1`,
        })
        .where(
          and(eq(projects.id, id), eq(projects.revision, expectedRevision)),
        )
        .returning(projectColumns)
        .get();
      if (updated) return updated;
      const exists = tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, id))
        .get();
      if (!exists)
        throw new DataError("NOT_FOUND", `Project ${id} was not found`);
      throw new DataError("CONFLICT", `Project ${id} has a different revision`);
    },
    { behavior: "immediate" },
  );
}
