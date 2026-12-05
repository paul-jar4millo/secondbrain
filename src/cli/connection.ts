import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export interface CliIO {
  env: NodeJS.ProcessEnv;
  stdin: Readable;
  stdout: { write: (chunk: string) => unknown };
  stderr: { write: (chunk: string) => unknown };
}

const minTokenLength = 32;
const maxTokenLength = 512;
// Leave room for a trailing CRLF after an ASCII token.
const maxTokenFileBytes = maxTokenLength + 2;

function tokenFileReadError(label: string): () => never {
  return () => {
    throw new Error(`Could not read ${label}.`);
  };
}

export async function readToken(
  filePath: string,
  stderr: Pick<CliIO, "stderr">["stderr"],
  label = "SB_MCP_TOKEN_FILE",
) {
  const readError = tokenFileReadError(label);
  const file = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch(readError);
  try {
    const info = await file.stat().catch(readError);
    if (!info.isFile()) throw new Error(`${label} must be a regular file.`);
    if (info.size > maxTokenFileBytes)
      throw new Error(`${label} is too large.`);

    const contents = await buffer(
      file.createReadStream({
        start: 0,
        end: maxTokenFileBytes,
        autoClose: false,
      }),
    ).catch(readError);
    if (contents.length > maxTokenFileBytes)
      throw new Error(`${label} is too large.`);
    const token = contents.toString("utf8").trim();
    if (
      token.length < minTokenLength ||
      token.length > maxTokenLength ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(token)
    ) {
      throw new Error(`${label} must contain a 32-512 character Bearer token.`);
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      stderr.write(
        `Warning: ${label} grants permissions to group or other users. Use chmod 600 to restrict access.\n`,
      );
    }
    return token;
  } finally {
    await file.close().catch(readError);
  }
}

/**
 * Whether a parsed URL's host is this machine: `localhost`, 127.0.0.0/8 or
 * `::1`. The URL parser has already normalized IPv4 forms such as `127.1`.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "[::1]" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/**
 * The MCP endpoint from SB_MCP_URL, validated. Plain `http:` is allowed only
 * to this machine, so the bearer token never crosses a network unencrypted
 * (threat model T23).
 */
export function endpointFrom(env: NodeJS.ProcessEnv): URL {
  const url = URL.parse(env.SB_MCP_URL?.trim() ?? "");
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new Error("Set SB_MCP_URL to the full HTTP(S) MCP endpoint URL.");
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    throw new Error(
      `SB_MCP_URL uses plain http:// to ${url.hostname}, which would send the token unencrypted. Use https://, or reach the server through an SSH tunnel and use http://127.0.0.1.`,
    );
  }
  return url;
}

export function httpTransport(url: URL, token: string) {
  return new StreamableHTTPClientTransport(url, {
    requestInit: {
      redirect: "error",
      headers: { authorization: `Bearer ${token}` },
    },
  });
}
