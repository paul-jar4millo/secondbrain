import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import type { ReadableStream, WritableStream } from "node:stream/web";
import { promisify } from "node:util";

export type AgentExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnFailed: boolean;
  stopped: boolean;
  /**
   * The agents worker went away before confirming the exit. It restarts its
   * container whenever that happens, which ends every agent process.
   */
  workerLost?: boolean;
};

export interface AgentProcess {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stop(): Promise<AgentExit>;
}

/** A local command, or a provider that the agents worker resolves itself. */
export type LaunchTarget =
  | { agentCommand: string; args: string[]; provider?: undefined }
  | { provider: string; agentCommand?: undefined; args?: undefined };

export type LaunchRequest = LaunchTarget & { role: string; cwd: string };

export type AgentLauncher = (request: LaunchRequest) => AgentProcess;

const runFile = promisify(execFile);
const windows = process.platform === "win32";

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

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
  // npm defaults to ~/.npm, which is read-only in the agents container.
  "NPM_CONFIG_CACHE",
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
  if (agentCommand === undefined)
    throw new Error("A local launch needs an agent command");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      inheritedEnvironment.has(name.toUpperCase()),
    ),
  );
  const child = spawn(agentCommand, args, {
    cwd,
    env,
    detached: !windows,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  // A peer can exit while a pending ACP write or stream shutdown is in flight.
  child.stdin.on("error", () => {});

  let result: Omit<AgentExit, "stopped"> | undefined;
  const exited = new Promise<Omit<AgentExit, "stopped">>((resolve) => {
    child.once("exit", (code, signal) => {
      result = { code, signal, spawnFailed: false };
      resolve(result);
    });
    // A failed spawn never emits exit.
    child.on("error", () => {
      if (child.pid === undefined) {
        result = { code: null, signal: null, spawnFailed: true };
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
      let stopped = false;
      const pid = child.pid;
      try {
        if (windows) {
          // Give an already-exiting peer time to report its exit status. Keep
          // stdin open so taskkill can walk the tree while its root is alive.
          await waitForExit(200);
          if (pid !== undefined && !result) {
            const taskkill = join(
              process.env.SystemRoot ?? "C:\\Windows",
              "System32",
              "taskkill.exe",
            );
            try {
              await runFile(taskkill, ["/PID", String(pid), "/T", "/F"], {
                windowsHide: true,
              });
              stopped = true;
            } catch (error) {
              if (!result) throw error;
            }
          }
        } else {
          child.stdin.end();
          await waitForExit(200);
          if (pid !== undefined) {
            // The group may still contain descendants after its leader exits.
            const leaderWasRunning = !result;
            if (signalGroup(pid, "SIGTERM")) {
              stopped = leaderWasRunning;
              await waitForExit(500);
              signalGroup(pid, "SIGKILL");
            }
          }
        }
        return { ...(await exited), stopped };
      } catch (error) {
        if (!result && child.kill("SIGKILL")) await exited;
        throw error;
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
      }
    },
  };
};
