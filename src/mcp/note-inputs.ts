import { z } from "zod";
import { pagingShape } from "../server/data/shared.js";
import { fitsPathLimits } from "../server/notes/paths.js";

const pathLimits = {
  message: "Path is too long: at most 4096 bytes and 255 bytes per name",
};
const notePath = z.string().min(1).max(4096).refine(fitsPathLimits, pathLimits);
const noteHash = z.string().regex(/^[0-9a-f]{64}$/);

export const notesListSchema = z.strictObject({
  ...pagingShape,
  prefix: z.string().max(4096).refine(fitsPathLimits, pathLimits).default(""),
  cursor: z.string().min(1).max(131_072).optional(),
});

export const notesReadSchema = z.strictObject({ path: notePath });

export const notesSearchSchema = z.strictObject({
  query: z.string().max(200).trim().min(1),
  limit: pagingShape.limit,
});

export const notesWriteSchema = z.strictObject({
  path: notePath,
  markdown: z.string(),
  expectedHash: noteHash.nullable(),
});
