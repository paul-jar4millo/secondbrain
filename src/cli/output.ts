const terminalControls = /[\p{Cc}\p{Bidi_Control}]/gu;

function escapeControl(character: string) {
  return `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

export function terminalMessage(value: string) {
  return value
    .replaceAll("\r\n", "\n")
    .replace(terminalControls, (character) =>
      character === "\n" || character === "\t"
        ? character
        : escapeControl(character),
    );
}

function cell(value: unknown) {
  if (value === null || value === undefined) return "-";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.replace(/\r?\n/g, "\\n").replace(terminalControls, escapeControl);
}

function table(headers: string[], rows: unknown[][]) {
  const cells = rows.map((row) => row.map(cell));
  const widths = headers.map((header) => header.length);
  for (const row of cells) {
    for (const [column, value] of row.entries()) {
      widths[column] = Math.max(widths[column] ?? 0, value.length);
    }
  }
  return [headers, ...cells]
    .map((row) =>
      row
        .map((value, i) =>
          i === row.length - 1 ? value : value.padEnd(widths[i] ?? 0),
        )
        .join("  "),
    )
    .join("\n");
}

type Result = Record<string, unknown>;

function record(value: unknown): Result {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Result)
    : {};
}

const listColumns: Record<string, [label: string, field: string][]> = {
  notes_list: [["Path", "path"]],
  notes_search: [
    ["Path", "path"],
    ["Excerpt", "excerpt"],
  ],
  projects_list: [
    ["ID", "id"],
    ["Title", "title"],
    ["Status", "status"],
    ["Revision", "revision"],
  ],
  tasks_list: [
    ["ID", "id"],
    ["Title", "title"],
    ["Status", "status"],
    ["Project", "projectId"],
    ["Due", "dueOn"],
    ["Revision", "revision"],
  ],
  finance_accounts: [
    ["ID", "id"],
    ["Name", "name"],
    ["Kind", "kind"],
    ["Currency", "currency"],
    ["Balance (minor)", "balanceMinor"],
    ["Closed at", "closedAt"],
  ],
  finance_movements: [
    ["ID", "id"],
    ["Date", "effectiveOn"],
    ["Kind", "kind"],
    ["Debit", "debitAccountId"],
    ["Credit", "creditAccountId"],
    ["Currency", "currency"],
    ["Amount (minor)", "amountMinor"],
    ["Reverses", "reversesId"],
    ["Memo", "memo"],
  ],
};

function fields(result: Result) {
  return table(["Field", "Value"], Object.entries(result));
}

const WEEK_MS = 7 * 86_400_000;

/** The usage metric (#67) in words, with a nudge when a check-in is due. */
function usageLines(usage: Result, now = Date.now()) {
  const days = (value: unknown) => {
    const { last7, last14 } = record(value);
    return `${cell(last7)} of the last 7 days, ${cell(last14)} of the last 14`;
  };
  const checkin = record(usage.checkin);
  const at = typeof checkin.at === "string" ? Date.parse(checkin.at) : NaN;
  const score = Number.isNaN(at)
    ? "none yet. Run sb checkin."
    : `${cell(checkin.score)}/5 on ${cell(checkin.at).slice(0, 10)}${
        now - at > WEEK_MS ? ". Due again: run sb checkin." : ""
      }`;
  // Older servers do not send it.
  const { included, omitted } = record(usage.brief);
  const briefLine =
    typeof included !== "number"
      ? []
      : [
          included === 0
            ? "  Session brief:          EMPTY: agents start without knowing you"
            : `  Session brief:          ${included} note${included === 1 ? "" : "s"}${
                typeof omitted === "number" && omitted > 0
                  ? `, ${omitted} left out (no room)`
                  : ""
              }`,
        ];
  return [
    `Usage (days in ${cell(usage.timeZone)}):`,
    `  Agents used the memory: ${days(usage.usedDays)}`,
    `  Sessions with a brief:  ${days(usage.briefDays)}`,
    ...briefLine,
    `  Weekly check-in:        ${score}`,
  ].join("\n");
}

export function formatResult(tool: string, result: Result) {
  const columns = listColumns[tool];
  if (columns && Array.isArray(result.items)) {
    const rows = result.items.map((item) =>
      columns.map(([, field]) => record(item)[field]),
    );
    const list = rows.length
      ? table(
          columns.map(([label]) => label),
          rows,
        )
      : "No results.";
    return typeof result.nextCursor === "string"
      ? `${list}\n\nNext cursor: ${cell(result.nextCursor)}`
      : list;
  }
  if (tool === "status_get" || tool === "notes_sync_resume") {
    const { components, usage, ...summary } = result;
    const rows = Object.entries(record(components)).map(([name, item]) => {
      const { state, since, message } = record(item);
      return [name, state, since, message];
    });
    // Present only for the owner's token, while notes sync is paused.
    const conflicting = record(
      record(record(components).notes).details,
    ).conflictingPaths;
    const conflicts = Array.isArray(conflicting)
      ? `\n\nConflicting notes:\n${conflicting.map((path) => `- ${cell(path)}`).join("\n")}`
      : "";
    const status = `${fields(summary)}\n\n${table(["Component", "State", "Since", "Message"], rows)}${conflicts}`;
    return usage === undefined
      ? status
      : `${status}\n\n${usageLines(record(usage))}`;
  }
  if (tool === "brief_get" && typeof result.brief === "string") {
    const invalid = Array.isArray(result.invalidPaths)
      ? result.invalidPaths.map((path) => `- ${cell(path)}`)
      : [];
    return [
      terminalMessage(result.brief),
      ...(invalid.length
        ? ["", "Invalid model notes (left out of the brief):", ...invalid]
        : []),
    ].join("\n");
  }
  if (tool === "notes_read" && typeof result.markdown === "string") {
    const { markdown, ...metadata } = result;
    return `${fields(metadata)}\n\n${terminalMessage(markdown)}`;
  }
  return fields(result);
}
