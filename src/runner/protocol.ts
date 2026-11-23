// JSON-lines protocol between the server and the agents worker.
//
// Control socket, one connection per agent process:
//   server → worker  {"type":"launch","role","provider","workspace"} (first line)
//                    {"type":"stdin","data":"<base64>"}
//                    {"type":"stop"}
//   worker → server  {"type":"stdout","data":"<base64>"}
//                    {"type":"stdout_end"}
//                    {"type":"exit",code,signal,spawnFailed,stopped}
//                    {"type":"stop_failed"}
// Closing the connection before "exit" stops the agent.
//
// The worker relays the same messages, tagged with an "id", to the launcher
// process over its private inherited pipe. There "launch" carries the
// resolved command, args and cwd instead of the provider and workspace.
//
// This module must not import runtime dependencies: the agents image ships it
// without node_modules.

import type { Readable } from "node:stream";

export const maxLineBytes = 1024 * 1024;
const name = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type Message = Record<string, unknown> & { type: string };

export function encode(message: Message) {
  return `${JSON.stringify(message)}\n`;
}

export function isName(value: unknown): value is string {
  return typeof value === "string" && name.test(value);
}

export function isBase64(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

export function isId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

export function isExit(message: Message) {
  return (
    message.type === "exit" &&
    (message.code === null || Number.isInteger(message.code)) &&
    (message.signal === null || typeof message.signal === "string") &&
    typeof message.spawnFailed === "boolean" &&
    typeof message.stopped === "boolean"
  );
}

/**
 * Calls `onMessage` for each JSON object line of `input`. Calls `onError`
 * once and stops reading on an oversized line or invalid JSON.
 */
export function readMessages(
  input: Readable,
  onMessage: (message: Message) => void,
  onError: (error: Error) => void,
) {
  let buffer = "";
  let failed = false;
  const fail = (error: Error) => {
    if (failed) return;
    failed = true;
    input.off("data", onData);
    onError(error);
  };
  const onData = (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline !== -1 && !failed) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          return fail(new Error("Invalid worker protocol line"));
        }
        if (
          typeof message !== "object" ||
          message === null ||
          Array.isArray(message) ||
          typeof (message as Message).type !== "string"
        )
          return fail(new Error("Invalid worker protocol message"));
        onMessage(message as Message);
      }
      newline = buffer.indexOf("\n");
    }
    if (buffer.length > maxLineBytes)
      fail(new Error("Worker protocol line is too long"));
  };
  input.setEncoding("utf8");
  input.on("data", onData);
}
