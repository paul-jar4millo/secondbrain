// Dependency-free stand-in for an ACP agent, mounted into the agents
// container by tests/sandbox/compose.e2e.yml. On its prompt it writes a note
// through the MCP server it was given, recording where it ran.
import { hostname } from "node:os";
import process from "node:process";
import { createInterface } from "node:readline";

let mcp;
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

async function callTool(name, args) {
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  };
  for (const header of mcp.headers) headers[header.name] = header.value;
  const response = await fetch(mcp.url, {
    method: "POST",
    headers,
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

async function prompt(id, sessionId) {
  const where = `uid=${process.getuid()} gid=${process.getgid()} hostname=${hostname()} cwd=${process.cwd()} npm_cache=${process.env.npm_config_cache}`;
  const note = await callTool("notes_write", {
    path: "sandbox-e2e.md",
    markdown: `# Sandbox e2e\n\n${where}\n`,
    expectedHash: null,
  });
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Wrote ${note.path}: ${where}` },
      },
    },
  });
  send({ id, result: { stopReason: "end_turn" } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: params.protocolVersion,
        agentCapabilities: { mcpCapabilities: { http: true } },
      },
    });
  } else if (method === "session/new") {
    [mcp] = params.mcpServers;
    send({ id, result: { sessionId: "sandbox-e2e" } });
  } else if (method === "session/prompt") {
    prompt(id, params.sessionId).catch((error) =>
      send({ id, error: { code: -32000, message: String(error) } }),
    );
  } else if (id !== undefined && method) {
    send({ id, error: { code: -32601, message: `Unsupported ${method}` } });
  }
});
