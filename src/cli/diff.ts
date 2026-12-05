/**
 * A unified line diff for `sb inbox`, with no dependency: a longest common
 * subsequence table, which is fine for notes of a few thousand lines.
 */

const CONTEXT = 3;
/** Above this many cells, show the whole change instead of aligning lines. */
const MAX_CELLS = 4_000_000;

type Op = { kind: " " | "-" | "+"; text: string };

function lines(text: string): string[] {
  if (text === "") return [];
  const split = text.replaceAll("\r\n", "\n").split("\n");
  if (split.at(-1) === "") split.pop();
  return split;
}

function operations(before: string[], after: string[]): Op[] {
  if (before.length * after.length > MAX_CELLS) {
    return [
      ...before.map((text) => ({ kind: "-" as const, text })),
      ...after.map((text) => ({ kind: "+" as const, text })),
    ];
  }
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      table[i * width + j] =
        before[i] === after[j]
          ? (table[(i + 1) * width + j + 1] ?? 0) + 1
          : Math.max(
              table[(i + 1) * width + j] ?? 0,
              table[i * width + j + 1] ?? 0,
            );
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      ops.push({ kind: " ", text: before[i++] ?? "" });
      j++;
    } else if (
      i < before.length &&
      (j >= after.length ||
        (table[(i + 1) * width + j] ?? 0) >= (table[i * width + j + 1] ?? 0))
    ) {
      // On a tie, removed lines come before added ones, as in `git diff`.
      ops.push({ kind: "-", text: before[i++] ?? "" });
    } else {
      ops.push({ kind: "+", text: after[j++] ?? "" });
    }
  }
  return ops;
}

/**
 * The change from `before` (null: the note does not exist) to `after`, as
 * unified diff hunks with three lines of context. Empty when equal.
 */
export function unifiedDiff(
  before: string | null,
  after: string,
  path: string,
): string {
  const ops = operations(lines(before ?? ""), lines(after));
  const changed = ops.flatMap((op, index) => (op.kind === " " ? [] : [index]));
  if (changed.length === 0) return "";
  const out = [
    before === null ? "--- /dev/null" : `--- a/${path}`,
    `+++ b/${path}`,
  ];
  let index = 0;
  while (index < changed.length) {
    const start = Math.max(0, (changed[index] ?? 0) - CONTEXT);
    let end = (changed[index] ?? 0) + CONTEXT + 1;
    while (
      index + 1 < changed.length &&
      (changed[index + 1] ?? 0) - CONTEXT <= end
    ) {
      index++;
      end = (changed[index] ?? 0) + CONTEXT + 1;
    }
    end = Math.min(end, ops.length);
    const hunk = ops.slice(start, end);
    const prior = ops.slice(0, start);
    const oldStart = prior.filter((op) => op.kind !== "+").length;
    const newStart = prior.filter((op) => op.kind !== "-").length;
    const oldCount = hunk.filter((op) => op.kind !== "+").length;
    const newCount = hunk.filter((op) => op.kind !== "-").length;
    out.push(
      `@@ -${oldCount ? oldStart + 1 : oldStart},${oldCount} +${newCount ? newStart + 1 : newStart},${newCount} @@`,
      ...hunk.map(({ kind, text }) => `${kind}${text}`),
    );
    index++;
  }
  return `${out.join("\n")}\n`;
}
