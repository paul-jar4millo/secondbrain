// Runs inside the server container (see e2e.sh): creates a task over MCP as
// the owner, delegates it to the sandboxed e2e-writer role, waits for the run
// and checks the note the fake agent wrote. Prints the outcome as JSON.
import process from "node:process";
import { setTimeout as sleep } from "node:timers/promises";

const token = process.env.SB_E2E_OWNER_TOKEN;
const expected = process.env.SB_E2E_EXPECT;

async function call(name, args) {
  const response = await fetch("http://127.0.0.1:8787/mcp", {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = await response.json();
  if (!response.ok || body.error || body.result?.isError)
    throw new Error(`${name} failed: ${JSON.stringify(body)}`);
  return body.result.structuredContent;
}

const task = await call("tasks_create", {
  title: "Sandbox e2e",
  bodyMd: "Write sandbox-e2e.md through Second Brain MCP.",
});
const started = await call("delegate", {
  taskId: task.id,
  role: "e2e-writer",
  startKey: "sandbox-e2e",
});
let run = started;
const deadline = Date.now() + 60_000;
while (["starting", "running"].includes(run.status) && Date.now() < deadline) {
  await sleep(500);
  run = await call("run_get", { runId: started.id });
}
const { items: events } = await call("run_events", {
  runId: started.id,
  limit: 50,
});
const note =
  run.status === "succeeded"
    ? (await call("notes_read", { path: "sandbox-e2e.md" })).markdown
    : null;
const ok = run.status === "succeeded" && note?.includes(expected);
console.log(JSON.stringify({ ok, run, events, note }, null, 2));
process.exit(ok ? 0 : 1);
