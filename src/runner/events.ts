import type { SessionUpdate, ToolKind } from "@agentclientprotocol/sdk";
import { messageLimit, type RunEvent } from "./store.js";

const maxEvents = 1000;
// Keep room for a split bearer token and redact before truncating text.
const textBufferLimit = messageLimit + 1024;
const redact = (text: string, token: string) =>
  text
    .replace(/[\p{Cc}\p{Cf}]/gu, (value) =>
      value === "\n" || value === "\t" ? value : "",
    )
    .replaceAll(token, "[REDACTED]")
    .replace(/\bBearer[\t ]+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]");

export function createEventRecorder(
  token: string,
  append: (event: RunEvent) => void,
) {
  let count = 0;
  let text = "";
  let truncated = false;
  const toolKinds = new Map<string, ToolKind>();

  function record(event: RunEvent) {
    if (count < maxEvents) {
      append(event);
    } else if (count === maxEvents) {
      append({
        kind: "error",
        payload: {
          code: "events_truncated",
          message: "Additional agent updates were omitted",
        },
      });
      toolKinds.clear();
    } else {
      return;
    }
    count += 1;
  }

  function flush() {
    if (text)
      record({
        kind: "message",
        payload: { text: redact(text, token).slice(0, messageLimit) },
      });
    text = "";
  }

  return {
    flush,
    update(update: SessionUpdate) {
      if (count > maxEvents) return;
      if (
        update.sessionUpdate === "agent_message_chunk" &&
        update.content.type === "text"
      ) {
        if (truncated) return;
        text += update.content.text.slice(0, textBufferLimit - text.length);
        if (text.length === textBufferLimit) {
          flush();
          truncated = true;
        }
      } else if (
        update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update"
      ) {
        const name = update.kind ?? toolKinds.get(update.toolCallId) ?? "other";
        const state =
          update.status ??
          (update.sessionUpdate === "tool_call" ? "pending" : undefined);
        if (!state) {
          if (update.kind && toolKinds.has(update.toolCallId))
            toolKinds.set(update.toolCallId, update.kind);
          return;
        }
        flush();
        truncated = false;
        record({ kind: "tool", payload: { name, state } });
        if (state === "completed" || state === "failed")
          toolKinds.delete(update.toolCallId);
        else toolKinds.set(update.toolCallId, name);
      }
    },
  };
}
