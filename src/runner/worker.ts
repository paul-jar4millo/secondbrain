// The agents worker runs inside the agents container as two processes,
// started by deploy/agents/start.sh under different UIDs:
//
// - `serve` owns the control socket the server connects to. It checks each
//   launch request, maps the provider to its approved executable and relays
//   the agent's stdio between the socket and the launcher.
// - `launch` runs as the agent UID, which cannot open the control socket. It
//   starts and stops agent processes on request from `serve` over the private
//   pipe the two inherit from start.sh.
//
// Only Node built-ins and the dependency-free protocol and launcher modules
// may be imported here: the agents image ships no node_modules for it.

import { chmod, mkdir, readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { isAbsolute, relative, resolve } from "node:path";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import type { WritableStreamDefaultWriter } from "node:stream/web";
import { pathToFileURL } from "node:url";
import {
  type AgentExit,
  type AgentLauncher,
  type AgentProcess,
  launchLocalAgent,
} from "./launcher.js";
import {
  encode,
  isBase64,
  isExit,
  isId,
  isName,
  type Message,
  readMessages,
} from "./protocol.js";

export type Provider = { command: string; args: string[] };
type Channel = { input: Readable; output: Writable };
type Log = (text: string) => void;

const spawnFailed: AgentExit = {
  code: null,
  signal: null,
  spawnFailed: true,
  stopped: false,
};

export function parseProviders(source: unknown) {
  const invalid = () => new Error("The providers file is invalid");
  if (typeof source !== "object" || source === null || Array.isArray(source))
    throw invalid();
  const providers = new Map<string, Provider>();
  for (const [name, value] of Object.entries(source)) {
    if (!isName(name) || typeof value !== "object" || value === null)
      throw invalid();
    const { command, args = [] } = value as {
      command?: unknown;
      args?: unknown;
    };
    if (
      typeof command !== "string" ||
      command.length === 0 ||
      !Array.isArray(args) ||
      !args.every((arg) => typeof arg === "string")
    )
      throw invalid();
    providers.set(name, { command, args });
  }
  return providers;
}

function insideRoot(root: string, path: string) {
  if (!isAbsolute(path)) return false;
  const rest = relative(resolve(root), resolve(path));
  return !rest.startsWith("..") && !isAbsolute(rest);
}

/** Listens on the control socket and relays launches to `channel`. */
export async function serveWorker({
  socketPath,
  providers,
  workspaceRoot,
  channel: { input, output },
  log = () => {},
}: {
  socketPath: string;
  providers: ReadonlyMap<string, Provider>;
  workspaceRoot: string;
  channel: Channel;
  log?: Log;
}) {
  let nextId = 1;
  const connections = new Map<number, Socket>();
  const send = (message: Message) => {
    if (output.writable) output.write(encode(message));
  };

  const server = createServer((socket) => {
    let id: number | undefined;
    let answered = false;
    socket.on("error", () => {});
    readMessages(
      socket,
      (message) => {
        if (answered) return;
        if (id === undefined) {
          const { role, provider, workspace } = message;
          const target = isName(provider) ? providers.get(provider) : undefined;
          if (
            message.type !== "launch" ||
            !isName(role) ||
            !target ||
            typeof workspace !== "string" ||
            !insideRoot(workspaceRoot, workspace)
          ) {
            log("rejected an invalid launch request");
            answered = true;
            socket.end(encode({ type: "exit", ...spawnFailed }));
            return;
          }
          id = nextId++;
          connections.set(id, socket);
          log(`launch ${id}: role ${role}, provider ${provider}`);
          send({
            type: "launch",
            id,
            role,
            command: target.command,
            args: target.args,
            cwd: resolve(workspace),
          });
        } else if (message.type === "stdin" && isBase64(message.data)) {
          send({ type: "stdin", id, data: message.data });
        } else if (message.type === "stop") {
          send({ type: "stop", id });
        } else {
          socket.destroy();
        }
      },
      () => socket.destroy(),
    );
    // A connection that ends before the agent exited stops the agent.
    socket.once("close", () => {
      if (id !== undefined && connections.delete(id))
        send({ type: "stop", id });
    });
  });

  const closed = Promise.withResolvers<void>();
  const closeServer = () => {
    server.close();
    for (const socket of connections.values()) socket.destroy();
  };
  const shutdown = () => {
    closeServer();
    closed.resolve();
  };
  readMessages(
    input,
    (message) => {
      const socket = isId(message.id) ? connections.get(message.id) : undefined;
      if (!socket) return;
      const { id, ...reply } = message;
      if (message.type === "stdout" || message.type === "stdout_end") {
        socket.write(encode(reply as Message));
      } else if (isExit(message) || message.type === "stop_failed") {
        connections.delete(id as number);
        socket.end(encode(reply as Message));
      }
    },
    (error) => {
      log(`launcher channel failed: ${error.message}`);
      shutdown();
    },
  );
  input.once("end", shutdown);
  input.once("close", shutdown);

  const unix = process.platform !== "win32";
  if (unix) await rm(socketPath, { force: true });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(socketPath, done);
  });
  // The directory already keeps out other users; this is the second layer.
  if (unix) await chmod(socketPath, 0o660);
  log(`listening on ${socketPath}`);

  return {
    /** Resolves when the launcher channel ends. */
    closed: closed.promise,
    /** Stops accepting launches and lets the launcher stop its agents. */
    close() {
      closeServer();
      output.end();
    },
  };
}

type Started = {
  child: AgentProcess;
  writer: WritableStreamDefaultWriter<Uint8Array>;
};

/** Starts and stops agent processes on request from `serveWorker`. */
export function runLauncher({
  channel: { input, output },
  launch = launchLocalAgent,
  log = () => {},
}: {
  channel: Channel;
  launch?: AgentLauncher;
  log?: Log;
}) {
  const agents = new Map<
    number,
    { work: Promise<Started | undefined>; stopping: boolean }
  >();
  const stops = new Set<Promise<void>>();
  const send = (message: Message) => {
    if (output.writable) output.write(encode(message));
  };

  async function start(id: number, message: Message) {
    const { role, command, args, cwd } = message;
    // Never overlap a new agent with one that is still being stopped.
    await Promise.all(stops);
    try {
      if (
        !isName(role) ||
        typeof command !== "string" ||
        !Array.isArray(args) ||
        !args.every((arg) => typeof arg === "string") ||
        typeof cwd !== "string"
      )
        throw new Error("Invalid launch");
      await mkdir(cwd, { recursive: true });
      const child = launch({ role, agentCommand: command, args, cwd });
      void (async () => {
        try {
          for await (const chunk of child.stdout)
            send({
              type: "stdout",
              id,
              data: Buffer.from(chunk).toString("base64"),
            });
        } catch {
          // The stream is destroyed while stopping.
        }
        send({ type: "stdout_end", id });
      })();
      return { child, writer: child.stdin.getWriter() };
    } catch {
      log(`launch ${id}: could not start the agent`);
      send({ type: "stdout_end", id });
      return undefined;
    }
  }

  function stop(id: number) {
    const agent = agents.get(id);
    if (!agent || agent.stopping) return;
    agent.stopping = true;
    const stopped = agent.work
      .then(async (started) => {
        try {
          const exit = started ? await started.child.stop() : spawnFailed;
          send({ type: "exit", id, ...exit });
        } catch {
          log(`launch ${id}: could not stop the agent process tree`);
          send({ type: "stop_failed", id });
        }
      })
      .finally(() => {
        agents.delete(id);
        stops.delete(stopped);
      });
    stops.add(stopped);
  }

  const done = Promise.withResolvers<void>();
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    for (const id of agents.keys()) stop(id);
    void Promise.all(stops).then(() => {
      output.end();
      done.resolve();
    });
  };
  readMessages(
    input,
    (message) => {
      if (ending || !isId(message.id)) return;
      const id = message.id;
      if (message.type === "launch" && !agents.has(id)) {
        agents.set(id, { work: start(id, message), stopping: false });
        return;
      }
      const agent = agents.get(id);
      if (!agent) return;
      if (message.type === "stdin" && isBase64(message.data)) {
        const bytes = Buffer.from(message.data, "base64");
        agent.work = agent.work.then(async (started) => {
          await started?.writer.write(bytes).catch(() => {});
          return started;
        });
      } else if (message.type === "stop") {
        stop(id);
      }
    },
    (error) => {
      log(`worker channel failed: ${error.message}`);
      end();
    },
  );
  input.once("end", end);
  input.once("close", end);
  return done.promise;
}

async function main(mode: string | undefined) {
  const log: Log = (text) => process.stderr.write(`worker ${mode}: ${text}\n`);
  const channel = { input: process.stdin, output: process.stdout };
  if (mode === "launch") {
    await runLauncher({ channel, log });
    process.exit(0);
  }
  if (mode !== "serve") {
    log("usage: worker.js serve|launch");
    process.exit(2);
  }
  const providersFile =
    process.env.SB_WORKER_PROVIDERS_FILE ?? "/etc/secondbrain/providers.json";
  const worker = await serveWorker({
    socketPath: process.env.SB_WORKER_SOCKET ?? "/run/sb-worker/worker.sock",
    providers: parseProviders(
      JSON.parse(await readFile(providersFile, "utf8")),
    ),
    workspaceRoot: process.env.SB_WORKER_WORKSPACE_ROOT ?? "/workspace",
    channel,
    log,
  });
  let stopping = false;
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.once(signal, () => {
      stopping = true;
      worker.close();
      // Give the launcher time to stop its agents and close the channel.
      setTimeout(() => process.exit(0), 5000).unref();
    });
  await worker.closed;
  if (!stopping) log("the launcher exited");
  // A lost launcher restarts the whole container, which ends every agent.
  process.exit(stopping ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv[2]);
