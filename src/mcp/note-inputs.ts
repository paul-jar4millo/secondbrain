import { z } from "zod";
import { pagingShape } from "../server/data/shared.js";

const notePath = z.string().min(1).max(4096);
const noteHash = z.string().regex(/^[0-9a-f]{64}$/);

export const notesListSchema = z.strictObject({
  ...pagingShape,
  prefix: z.string().max(4096).default(""),
  cursor: z.string().min(1).max(131_072).optional(),
});

export const notesReadSchema = z.strictObject({ path: notePath });

export const notesSearchSchema = z.strictObject({
  query: z.string().max(200).trim().min(1),
  limit: pagingShape.limit,
});

export const briefGetSchema = z.strictObject({
  tags: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  query: z.string().max(200).trim().min(1).optional(),
});

export const notesWriteSchema = z.strictObject({
  path: notePath,
  markdown: z.string(),
  expectedHash: noteHash.nullable(),
});

export const notesAppendSchema = z.strictObject({
  path: notePath,
  text: z.string().min(1),
});
