/** Resolves Markdown paths within the working copy, rejecting links and case aliases. */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

const drivePrefix = /^[A-Za-z]:/;

export class InvalidNotePathError extends Error {
  constructor(readonly path: string) {
    super(`Invalid note path: ${path}`);
    this.name = "InvalidNotePathError";
  }
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function isSafeSegment(segment: string): boolean {
  if (segment === ".." || /^\.git$/i.test(segment) || /[\0\\]/.test(segment))
    return false;
  if (process.platform !== "win32") return true;
  return !(
    /[. ]$|[<>:"|?*]/.test(segment) ||
    /^(?:git~1|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(
      segment,
    )
  );
}

/** Common filesystem limits (NAME_MAX, PATH_MAX), counted in UTF-8 bytes. */
export const MAX_SEGMENT_BYTES = 255;
export const MAX_PATH_BYTES = 4096;

/**
 * Whether a normalized path fits the limits, so an overlong name fails as
 * bad input before the filesystem reports ENAMETOOLONG.
 */
export function fitsPathLimits(segments: readonly string[]): boolean {
  let total = Math.max(0, segments.length - 1);
  for (const segment of segments) {
    const bytes = Buffer.byteLength(segment, "utf8");
    if (bytes > MAX_SEGMENT_BYTES) return false;
    total += bytes;
  }
  return total <= MAX_PATH_BYTES;
}

function normalize(input: string): string {
  const path = input.replaceAll("\\", "/");
  const segments = path
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  if (
    path.startsWith("/") ||
    drivePrefix.test(segments[0] ?? "") ||
    segments.some((part) => !isSafeSegment(part)) ||
    !fitsPathLimits(segments)
  ) {
    throw new InvalidNotePathError(input);
  }
  return segments.join("/");
}

function isMarkdown(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

export function normalizeNotePath(input: string): string {
  const path = normalize(input);
  if (!isMarkdown(path)) throw new InvalidNotePathError(input);
  return path;
}

/**
 * Returns the filename for a note after checking every existing component:
 * directories and the note must not be links, and each name must match the
 * on-disk spelling exactly. A name that differs from an existing entry only
 * by case is rejected on every platform, so Git and the filesystem always
 * agree on which file a path means, on case-insensitive Windows as on Linux.
 *
 * The checks run before the file is opened, so they assume the service owns
 * its working copy exclusively: nothing else may swap a directory for a link
 * in it while the service runs.
 */
export async function noteFilename(
  root: string,
  path: string,
): Promise<string> {
  const segments = path.split("/");
  let current = root;
  for (const [index, segment] of segments.entries()) {
    const names = await readdir(current).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    if (!names) break;
    if (!names.includes(segment)) {
      const folded = segment.toLowerCase();
      if (names.some((name) => name.toLowerCase() === folded)) {
        throw new InvalidNotePathError(path);
      }
      break;
    }

    current = join(current, segment);
    const info = await lstat(current);
    const isLeaf = index === segments.length - 1;
    if (isLeaf ? !info.isFile() || info.nlink > 1 : !info.isDirectory()) {
      throw new InvalidNotePathError(path);
    }
  }
  return join(root, ...segments);
}

export async function listNotes(
  root: string,
  input: string,
): Promise<string[]> {
  const normalized = normalize(input);
  const prefix =
    normalized && /[/\\]$/.test(input) ? `${normalized}/` : normalized;
  const notes: string[] = [];

  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(join(root, directory), {
      withFileTypes: true,
    })) {
      if (
        !isSafeSegment(entry.name) ||
        (!directory && drivePrefix.test(entry.name))
      )
        continue;
      const path = `${directory}${entry.name}`;
      if (
        entry.isDirectory() &&
        (path.startsWith(prefix) || prefix.startsWith(`${path}/`))
      ) {
        await visit(`${path}/`);
      } else if (
        entry.isFile() &&
        isMarkdown(path) &&
        path.startsWith(prefix)
      ) {
        const info = await lstat(join(root, path));
        if (info.isFile() && info.nlink === 1) notes.push(path);
      }
    }
  }

  await visit("");
  return notes.sort();
}
