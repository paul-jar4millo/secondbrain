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
// Closing the connection before "exit" stops the agent. A connection whose
// first line is {"type":"health"} gets {"type":"healthy"} only while the
// launcher answers its liveness pings.
//
// The worker relays the same messages, tagged with an "id", to the launcher
// process over its private inherited pipe. There "launch" carries the
// resolved command, args and cwd instead of the provider and workspace, and
// the worker sends {"type":"ping","seq"} that the launcher answers with
// {"type":"pong","seq"}.
//
// Every "data" field carries at most maxDataBytes, so every line stays well
// below maxLineBytes; a longer line ends the connection or channel.
//
// This module must not import runtime dependencies: the agents image ships it
// without node_modules.

import type { Readable, Writable } from "node:stream";

export const maxLineBytes = 1024 * 1024;
/** Largest decoded stdin or stdout payload carried by one message. */
export const maxDataBytes = 64 * 1024;
const maxDataLength = 4 * Math.ceil(maxDataBytes / 3);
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

/** A base64 payload of at most maxDataBytes. */
export function isData(value: unknown): value is string {
  return (
    isBase64(value) &&
    value.length <= maxDataLength &&
    Buffer.byteLength(value, "base64") <= maxDataBytes
  );
}

/** Splits `bytes` into base64 payloads of at most maxDataBytes each. */
export function* dataChunks(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let start = 0; start < buffer.length; start += maxDataBytes)
    yield buffer.subarray(start, start + maxDataBytes).toString("base64");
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

/** Resolves once `stream` can take more data, or once it can take none. */
export function drained(stream: Writable) {
  if (!stream.writableNeedDrain || stream.destroyed) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      stream.off("drain", done);
      stream.off("close", done);
      stream.off("error", done);
      resolve();
    };
    stream.on("drain", done);
    stream.on("close", done);
    stream.on("error", done);
  });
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
    buffer = "";
    input.off("data", onData);
    onError(error);
  };
  const onData = (chunk: Buffer | string) => {
    buffer += chunk.toString();
    let newline = buffer.indexOf("\n");
    while (newline !== -1 && !failed) {
      // Check each line before parsing it, not only the unterminated rest.
      if (newline > maxLineBytes)
        return fail(new Error("Worker protocol line is too long"));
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
