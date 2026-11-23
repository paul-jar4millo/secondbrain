import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { ReadableStream, WritableStream } from "node:stream/web";
import type { RunnerProfile } from "./profiles.js";

export type AgentExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnFailed: boolean;
  stopped: boolean;
};

export interface AgentProcess {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stop(): Promise<AgentExit>;
}

export type AgentLauncher = (
  profile: Pick<RunnerProfile, "agentCommand" | "args" | "cwd">,
) => AgentProcess;

const inheritedEnvironment = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "WINDIR",
  "TMP",
  "TEMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
]);

export const launchLocalAgent: AgentLauncher = ({
  agentCommand,
  args,
  cwd,
}) => {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      inheritedEnvironment.has(name.toUpperCase()),
    ),
  );
  const child = spawn(agentCommand, args, {
    cwd,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });

  let result: AgentExit | undefined;
  let stopped = false;
  const exited = new Promise<AgentExit>((resolve) => {
    child.once("exit", (code, signal) => {
      result = { code, signal, stopped, spawnFailed: false };
      resolve(result);
    });
    // A failed spawn never emits exit. Later errors can also come from kill().
    child.on("error", () => {
      if (child.pid === undefined) {
        result = { code: null, signal: null, stopped, spawnFailed: true };
        resolve(result);
      }
    });
  });

  async function waitForExit(ms: number) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    stdin: Writable.toWeb(child.stdin),
    stdout: Readable.toWeb(child.stdout),
    async stop() {
      child.stdin.end();
      await waitForExit(200);
      if (!result) {
        stopped = child.kill("SIGTERM");
        await waitForExit(500);
      }
      if (!result && child.kill("SIGKILL")) stopped = true;
      const exit = await exited;
      child.stdout.destroy();
      return exit;
    },
  };
};
