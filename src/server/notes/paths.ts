/** Resolves Markdown paths within the working copy, rejecting links and case aliases. */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

const drivePrefix = /^[A-Za-z]:/;

/** Longest file or folder name common filesystems accept, in UTF-8 bytes. */
export const maxSegmentBytes = 255;
/** Longest note path accepted, in UTF-8 bytes (Linux `PATH_MAX`). */
export const maxNotePathBytes = 4096;

export class InvalidNotePathError extends Error {
  constructor(readonly path: string) {
    super(`Invalid note path: ${path}`);
    this.name = "InvalidNotePathError";
  }
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** True for a filesystem error caused by a name or path that is too long. */
export function isPathTooLong(error: unknown): boolean {
  return (
    error instanceof Error && "code" in error && error.code === "ENAMETOOLONG"
  );
}

/** Checks the byte limits of a note path before it reaches the filesystem. */
export function fitsPathLimits(input: string): boolean {
  return (
    Buffer.byteLength(input, "utf8") <= maxNotePathBytes &&
    input
      .split(/[/\\]/)
      .every((part) => Buffer.byteLength(part, "utf8") <= maxSegmentBytes)
  );
}

export function isSafeSegment(segment: string): boolean {
  if (
    segment === ".." ||
    /^\.git$/i.test(segment) ||
    /[\0\\]/.test(segment) ||
    Buffer.byteLength(segment, "utf8") > maxSegmentBytes
  )
    return false;
  if (process.platform !== "win32") return true;
  return !(
    /[. ]$|[<>:"|?*]/.test(segment) ||
    /^(?:git~1|con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(
      segment,
    )
  );
}

function normalize(input: string): string {
  const path = input.replaceAll("\\", "/");
  const segments = path
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  if (
    Buffer.byteLength(input, "utf8") > maxNotePathBytes ||
    path.startsWith("/") ||
    drivePrefix.test(segments[0] ?? "") ||
    segments.some((part) => !isSafeSegment(part))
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
