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
  run_events: [
    ["Seq", "seq"],
    ["Kind", "kind"],
    ["Detail", "payload"],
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

export function formatResult(tool: string, result: Result) {
  if (tool === "delegate") return cell(result.id);
  if (tool === "run_log_header") return `Run ${cell(result.runId)}`;
  if (tool === "run_event") {
    return [result.seq, result.kind, result.payload].map(cell).join("  ");
  }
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
    if (tool === "run_events") return `Run ${cell(result.runId)}\n${list}`;
    return typeof result.nextCursor === "string"
      ? `${list}\n\nNext cursor: ${cell(result.nextCursor)}`
      : list;
  }
  if (tool === "status_get" || tool === "notes_sync_resume") {
    const { components, ...summary } = result;
    const rows = Object.entries(record(components)).map(([name, item]) => {
      const { state, since, message } = record(item);
      return [name, state, since, message];
    });
    return `${fields(summary)}\n\n${table(["Component", "State", "Since", "Message"], rows)}`;
  }
  if (tool === "notes_read" && typeof result.markdown === "string") {
    const { markdown, ...metadata } = result;
    return `${fields(metadata)}\n\n${terminalMessage(markdown)}`;
  }
  return fields(result);
}
