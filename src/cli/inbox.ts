/**
 * `sb inbox` (#63): the owner reviews, approves and rejects proposals. It
 * calls the server's `/proposals` routes, never MCP, with a token that holds
 * the owner-only `memory:approve` scope.
 */
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { type CliIO, endpointFrom, readToken } from "./connection.js";
import { unifiedDiff } from "./diff.js";
import { terminalMessage } from "./output.js";
import { hiddenContent, reveal } from "./reveal.js";

export const INBOX_USAGE = [
  "Usage:",
  "  sb inbox [--status <pending|applied|rejected>]",
  "  sb inbox review",
  "  sb inbox show <id>",
  "  sb inbox approve <id> [--file <edited.md>]",
  "  sb inbox reject <id> --reason <text>",
  "",
  "Lists proposals with a diff against the current note. review shows the",
  "pending ones one by one and asks what to do with each. <id> is the full",
  "ID or a unique prefix of at least 4 characters. approve --file applies",
  "your edited version instead of the proposed text. Needs the owner token",
  "with the memory:approve scope (SB_MCP_URL, SB_MCP_TOKEN_FILE).",
  "",
].join("\n");

export class InboxError extends Error {
  constructor(
    readonly exitCode: 1 | 2 | 3 | 4,
    message: string,
  ) {
    super(message);
  }
}

interface InboxProposal {
  id: string;
  kind: string;
  path: string;
  /** The source of a move; the note keeps its content (ADR-0020). */
  fromPath?: string | null;
  status: string;
  actor: string;
  source: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decidedVia: string | null;
  reason: string | null;
  commitOid: string | null;
  markdown: string;
  current: { markdown: string; hash: string } | null;
  stale: boolean;
}

const statuses = ["pending", "applied", "rejected"] as const;

type Request = (
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
) => Promise<unknown>;

async function client({ env, stderr }: CliIO): Promise<Request> {
  let base: URL;
  try {
    base = endpointFrom(env);
  } catch (error) {
    throw new InboxError(3, (error as Error).message);
  }
  const tokenFile = env.SB_MCP_TOKEN_FILE?.trim();
  if (!tokenFile) {
    throw new InboxError(
      3,
      "Set SB_MCP_TOKEN_FILE to a file containing the owner's Bearer token.",
    );
  }
  let token: string;
  try {
    token = await readToken(tokenFile, stderr);
  } catch (error) {
    throw new InboxError(3, (error as Error).message);
  }
  return async (method, path, body) => {
    // Relative to the MCP endpoint, so a path prefix in SB_MCP_URL is kept.
    const url = new URL(path, base);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(body && { "content-type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
      });
    } catch {
      throw new InboxError(
        3,
        "Could not connect to the server. Check SB_MCP_URL.",
      );
    }
    const data = (await response.json().catch(() => null)) as {
      code?: unknown;
      message?: unknown;
    } | null;
    if (response.ok) return data;
    const code = typeof data?.code === "string" ? data.code : "ERROR";
    const message =
      typeof data?.message === "string"
        ? data.message
        : `The server returned HTTP ${response.status}.`;
    if (response.status === 401 || response.status === 403) {
      throw new InboxError(
        3,
        `${code}: ${message} sb inbox needs the owner token with the memory:approve scope.`,
      );
    }
    throw new InboxError(code === "BUSY" ? 4 : 1, `${code}: ${message}`);
  };
}

function short(id: string) {
  return id.slice(0, 8);
}

async function list(request: Request, status: string) {
  const { items } = (await request(
    "GET",
    `proposals?status=${encodeURIComponent(status)}`,
  )) as { items: InboxProposal[] };
  return items;
}

/** A full ID or a unique prefix among the proposals with these statuses. */
async function resolve(
  request: Request,
  input: string,
  among: readonly string[],
): Promise<string> {
  const value = input.trim().toLowerCase();
  if (/^[0-9a-f-]{36}$/.test(value)) return value;
  if (!/^[0-9a-f-]{4,}$/.test(value)) {
    throw new InboxError(2, "Give a proposal ID or a prefix of 4+ characters.");
  }
  const matches = [];
  for (const status of among) {
    for (const item of await list(request, status)) {
      if (item.id.startsWith(value)) matches.push(item.id);
    }
  }
  if (matches.length === 1) return matches[0] as string;
  throw new InboxError(
    1,
    matches.length === 0
      ? `NOT_FOUND: No ${among.join(" or ")} proposal starts with ${value}.`
      : `Ambiguous ID ${value}; give more characters.`,
  );
}

/** Hidden-content warnings and the diff of a proposed note change. */
function renderChange(item: InboxProposal): string[] {
  const lines = hiddenContent(item.markdown).map(
    (warning) => `  HIDDEN CONTENT: ${warning}`,
  );
  const diff = unifiedDiff(
    item.current ? reveal(item.current.markdown) : null,
    reveal(item.markdown),
    item.path,
  );
  lines.push(diff ? diff.trimEnd() : "  (no change to the current note)");
  return lines;
}

/**
 * One proposal for the owner. The text is shown raw, with invisible
 * characters made visible and hidden markup flagged (threat model T19);
 * `full` adds the whole proposed text, not only the diff.
 */
function render(item: InboxProposal, full = false): string {
  const target = item.fromPath
    ? `${reveal(item.fromPath)} -> ${reveal(item.path)}`
    : reveal(item.path);
  const lines = [
    `${short(item.id)}  ${item.kind}  ${target}  (${item.status})`,
    `  proposed by ${item.actor} at ${item.createdAt}`,
  ];
  if (item.source) {
    // One line, so a source cannot fake a second proposal or a diff.
    const source = reveal(item.source).replace(/\s+/g, " ");
    lines.push(`  source (claimed by agent, unverified): ${source}`);
  }
  if (item.status === "pending") {
    if (item.stale) {
      lines.push(
        "  STALE: the note changed after this proposal; approving fails. Reject it or ask for a new one.",
      );
    }
    if (item.fromPath) {
      lines.push(
        "  MOVE: the content stays the same and keeps its history; links to the old path are not updated.",
        "  The new folder's rules decide who can read and write it from now on.",
      );
    } else {
      lines.push(...renderChange(item));
    }
  } else {
    lines.push(
      `  ${item.status} by ${item.decidedBy ?? "-"}${item.decidedVia ? ` via ${item.decidedVia}` : ""} at ${item.decidedAt ?? "-"}`,
    );
    if (item.reason) lines.push(`  reason: ${item.reason}`);
    if (item.commitOid) lines.push(`  commit: ${item.commitOid}`);
  }
  if (full) {
    lines.push(
      "  Proposed text, raw:",
      ...reveal(item.markdown)
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `  | ${line}`),
    );
  }
  return lines.join("\n");
}

/**
 * `sb inbox review`: one pass over the pending proposals, one decision each.
 * There is deliberately no "approve all": approving without reading would
 * defeat the gate (threat model T21). An approval names the proposal, so a
 * line typed or piped before the proposal was shown cannot approve it. When
 * the input ends, nothing more is decided. Prompts go to stderr, like
 * `sb checkin`.
 */
async function review(request: Request, io: CliIO): Promise<0 | 1> {
  const items = await list(request, "pending");
  const say = (text: string) => io.stdout.write(`${terminalMessage(text)}\n`);
  if (items.length === 0) {
    say("No pending proposals.");
    return 0;
  }
  const prompt = createInterface({ input: io.stdin, terminal: false });
  // Keeps lines that arrive while a request is running.
  const lines = prompt[Symbol.asyncIterator]();
  /** The trimmed answer, or undefined when the input ended. */
  const ask = async (question: string): Promise<string | undefined> => {
    io.stderr.write(`${question}\n> `);
    const { value, done } = await lines.next();
    return done ? undefined : value.trim();
  };
  const count = { approved: 0, rejected: 0, skipped: 0, failed: 0 };

  /** Asks until the proposal is settled; false ends the review. */
  const settle = async (item: InboxProposal): Promise<boolean> => {
    const path = `proposals/${encodeURIComponent(item.id)}`;
    const choices = terminalMessage(
      `${reveal(item.path)}: ${item.stale ? "" : `"a ${item.id.slice(0, 4)}" to approve, `}[r]eject, [s]kip or [q]uit?`,
    );
    for (;;) {
      const answer = (await ask(choices))?.toLowerCase();
      if (answer === undefined || answer === "q" || answer === "quit")
        return false;
      if (answer === "s" || answer === "skip") {
        count.skipped += 1;
        return true;
      }
      const [, named] = /^a(?:pprove)?\s+([0-9a-f-]{4,})$/.exec(answer) ?? [];
      if (!item.stale && named && item.id.startsWith(named)) {
        // Send the text that was shown: the server may hold an owner edit
        // from an approval that failed. A move has no text to send.
        await request(
          "POST",
          `${path}/approve`,
          item.fromPath ? {} : { markdown: item.markdown },
        );
        count.approved += 1;
        say(`Applied ${short(item.id)}.`);
        return true;
      }
      if (answer === "r" || answer === "reject") {
        const reason = await ask("Why? (the reason is kept with the proposal)");
        if (reason === undefined) return false;
        if (!reason) {
          io.stderr.write("A rejection needs a reason. Nothing was decided.\n");
          continue;
        }
        await request("POST", `${path}/reject`, { reason });
        count.rejected += 1;
        say(`Rejected ${short(item.id)}.`);
        return true;
      }
    }
  };

  try {
    for (const [index, item] of items.entries()) {
      say(`\n[${index + 1}/${items.length}] ${render(item)}\n`);
      try {
        if (!(await settle(item))) break;
      } catch (error) {
        // One refused decision (such as a note that just changed) does not
        // end the review; a lost connection or a bad token does.
        if (!(error instanceof InboxError) || error.exitCode !== 1) throw error;
        count.failed += 1;
        io.stderr.write(`${terminalMessage(error.message)}\n`);
      }
    }
  } finally {
    prompt.close();
    const decided = count.approved + count.rejected;
    say(
      `\nApproved ${count.approved}, rejected ${count.rejected}, skipped ${count.skipped}, failed ${count.failed}. Still pending: ${items.length - decided}.`,
    );
  }
  return count.failed > 0 ? 1 : 0;
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        status: { type: "string" },
        file: { type: "string" },
        reason: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    throw new InboxError(2, (error as Error).message);
  }
}

/** Runs `sb inbox`; `argv` starts after `inbox`. Returns the exit code. */
export async function runInbox(argv: string[], io: CliIO): Promise<0 | 1> {
  const { values, positionals } = parse(argv);
  if (values.help) {
    io.stdout.write(INBOX_USAGE);
    return 0;
  }
  const [action = "list", id, ...extra] = positionals;
  const allowed: Record<string, string[]> = {
    list: ["status"],
    review: [],
    show: [],
    approve: ["file"],
    reject: ["reason"],
  };
  const flags = allowed[action];
  if (!flags) throw new InboxError(2, `Unknown inbox action ${action}.`);
  const needsId = action !== "list" && action !== "review";
  if (extra.length > 0 || needsId !== (id !== undefined)) {
    throw new InboxError(2, INBOX_USAGE.trimEnd());
  }
  for (const flag of ["status", "file", "reason"] as const) {
    if (values[flag] !== undefined && !flags.includes(flag)) {
      throw new InboxError(
        2,
        `Unexpected option --${flag} for inbox ${action}.`,
      );
    }
  }
  if (action === "review" && values.json) {
    throw new InboxError(2, "inbox review is interactive; omit --json.");
  }
  const status = values.status ?? "pending";
  if (!(statuses as readonly string[]).includes(status)) {
    throw new InboxError(2, "--status must be pending, applied or rejected.");
  }
  if (action === "reject" && !values.reason?.trim()) {
    throw new InboxError(2, "inbox reject needs --reason <text>.");
  }
  let edited: string | undefined;
  if (values.file !== undefined) {
    try {
      edited = await readFile(values.file, "utf8");
    } catch {
      throw new InboxError(2, "Could not read the --file note.");
    }
  }

  const request = await client(io);
  if (action === "review") return review(request, io);
  const write = (data: unknown, text: string) =>
    io.stdout.write(
      values.json ? `${JSON.stringify(data)}\n` : `${terminalMessage(text)}\n`,
    );

  if (action === "list") {
    const items = await list(request, status);
    write(
      { items },
      items.length === 0
        ? `No ${status} proposals.`
        : [
            ...items.map((item) => render(item)),
            ...(status === "pending"
              ? [
                  "",
                  "Review one by one: sb inbox review",
                  "Approve: sb inbox approve <id> [--file <edited.md>]",
                  "Reject:  sb inbox reject <id> --reason <text>",
                ]
              : []),
          ].join("\n\n"),
    );
    return 0;
  }
  const among = action === "show" ? statuses : (["pending"] as const);
  const full = await resolve(request, id as string, among);
  const path = `proposals/${encodeURIComponent(full)}`;
  if (action === "show") {
    const item = (await request("GET", path)) as InboxProposal;
    write(item, render(item, true));
  } else if (action === "approve") {
    const item = (await request(
      "POST",
      `${path}/approve`,
      edited === undefined ? {} : { markdown: edited },
    )) as InboxProposal;
    write(
      item,
      `Applied ${short(item.id)} to ${item.fromPath ? `${item.fromPath} -> ` : ""}${item.path}${item.commitOid ? ` (commit ${item.commitOid.slice(0, 12)})` : " (no change)"}.`,
    );
  } else {
    const item = (await request("POST", `${path}/reject`, {
      reason: values.reason,
    })) as InboxProposal;
    write(item, `Rejected ${short(item.id)}: ${item.reason}`);
  }
  return 0;
}
