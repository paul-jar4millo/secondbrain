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

/** The MCP endpoint from SB_MCP_URL, validated. */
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
