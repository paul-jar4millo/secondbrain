import assert from "node:assert/strict";
import process from "node:process";
import { Readable, Writable } from "node:stream";
import {
  agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const mode = process.argv[2];
let authorization: string;
const { promise: cancelled, resolve: cancel } = Promise.withResolvers<void>();

const app = agent()
  .onRequest("initialize", ({ params }) => {
    assert.equal(params.protocolVersion, PROTOCOL_VERSION);
    assert.equal(params.clientCapabilities?.terminal, false);
    assert.equal(params.clientCapabilities?.fs?.readTextFile, false);
    assert.equal(params.clientCapabilities?.fs?.writeTextFile, false);
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: { mcpCapabilities: { http: true } },
    };
  })
  .onRequest("session/new", async ({ params }) => {
    assert.equal(params.cwd, process.cwd());
    const [mcp] = params.mcpServers;
    assert.ok(mcp && "type" in mcp && mcp.type === "http");
    const header = mcp.headers.find(({ name }) => name === "Authorization");
    assert.ok(header);
    authorization = header.value;
    if (mode === "mcp") {
      const response = await fetch(mcp.url, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      const { result } = z
        .object({ result: ListToolsResultSchema })
        .parse(await response.json());
      assert.deepEqual(
        result.tools.map(({ name }) => name),
        ["notes_list", "notes_read", "notes_search"],
      );
    }
    return { sessionId: "fixture-session" };
  })
  .onNotification("session/cancel", () => cancel())
  .onRequest("session/prompt", async ({ client, params }) => {
    assert.match(
      params.prompt
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n"),
      /Fixture title[\s\S]+Fixture body/,
    );
    const sessionId = params.sessionId;
    const update = (update: SessionUpdate) =>
      client.notify("session/update", { sessionId, update });
    const message = (text: string) =>
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
    await message("First message");
    if (mode === "crash") process.exit(7);
    if (mode === "hang") {
      const keepAlive = setInterval(() => {}, 1000);
      try {
        await cancelled;
      } finally {
        clearInterval(keepAlive);
      }
      return { stopReason: "cancelled" };
    }
    const toolCall = {
      toolCallId: "fixture-tool",
      title: authorization,
      kind: "read" as const,
      rawInput: { authorization },
    };
    const { outcome } = await client.request<
      RequestPermissionResponse,
      RequestPermissionRequest
    >("session/request_permission", {
      sessionId,
      toolCall,
      options: [
        { kind: "allow_once", optionId: "allow", name: "Allow" },
        { kind: "reject_once", optionId: "reject", name: "Reject" },
      ],
    });
    assert.equal(outcome.outcome, "selected");
    await update({
      sessionUpdate: "tool_call",
      ...toolCall,
      status: "pending",
    });
    await update({
      sessionUpdate: "tool_call_update",
      toolCallId: toolCall.toolCallId,
      status: "completed",
    });
    await message(
      `Permission ${outcome.optionId}. ${authorization.slice(0, 22)}`,
    );
    await message(`${authorization.slice(22)} ${"x".repeat(30_000)}`);
    return { stopReason: "end_turn" };
  });

const connection = app.connect(
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
);
await connection.closed;
