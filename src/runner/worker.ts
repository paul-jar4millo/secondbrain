// The agents worker runs inside the agents container as two long-lived
// processes, started by deploy/agents/start.sh under different UIDs, plus a
// short-lived step before each agent:
//
// - `serve` owns the control socket the server connects to. It checks each
//   launch request, maps the provider to its approved executable and relays
//   the agent's stdio between the socket and the launcher. It pings the
//   launcher and ends the container when the launcher stops answering.
// - `launch` runs as its own UID, which cannot open the control socket and
//   which agents cannot signal, trace or inspect. It keeps only the
//   capabilities to start agents as the agent UID and to stop them, and talks
//   to `serve` over the private pipe the two inherit from start.sh.
// - `agent` runs as the agent UID: it creates and enters the workspace,
//   checks that it really lies under the workspace root, and executes the
//   agent in its place.
// - `health` is the container healthcheck.
//
// Only Node built-ins and the dependency-free protocol and launcher modules
// may be imported here: the agents image ships no node_modules for it.

import { accessSync, constants, statSync } from "node:fs";
import { chmod, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import type { Readable, Writable } from "node:stream";
import type { WritableStreamDefaultWriter } from "node:stream/web";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type AgentExit,
  type AgentLauncher,
  type AgentProcess,
  launchLocalAgent,
} from "./launcher.js";
import {
  dataChunks,
  drained,
  encode,
  isData,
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

/**
 * Creates `cwd` and returns its real path, which must lie under the real
 * `root`: a symlink a task planted in the shared workspace cannot move an
 * agent's working directory elsewhere.
 */
export async function prepareWorkspace(root: string, cwd: string) {
  if (!insideRoot(root, cwd))
    throw new Error("The workspace is outside the workspace root");
  const realRoot = await realpath(root);
  const rel = relative(resolve(root), resolve(cwd));
  let current = realRoot;
  if (rel !== "") {
    for (const part of rel.split(sep)) {
      if (!part || part === ".") continue;
      const next = join(current, part);
      try {
        const resolved = await realpath(next);
        if (!insideRoot(realRoot, resolved))
          throw new Error("The workspace resolves outside the workspace root");
        current = resolved;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await mkdir(next);
        const resolved = await realpath(next);
        if (!insideRoot(realRoot, resolved))
          throw new Error("The workspace resolves outside the workspace root");
        current = resolved;
      }
    }
  }
  const realCwd = await realpath(cwd);
  if (!insideRoot(realRoot, realCwd))
    throw new Error("The workspace resolves outside the workspace root");
  return realCwd;
}

/** Listens on the control socket and relays launches to `channel`. */
export async function serveWorker({
  socketPath,
  providers,
  workspaceRoot,
  channel: { input, output },
  log = () => {},
  pingIntervalMs = 5_000,
  livenessTimeoutMs = 15_000,
  stopTimeoutMs = 10_000,
  maxBufferedBytes = 8 * 1024 * 1024,
}: {
  socketPath: string;
  providers: ReadonlyMap<string, Provider>;
  workspaceRoot: string;
  channel: Channel;
  log?: Log;
  /** How often the launcher is pinged. */
  pingIntervalMs?: number;
  /** Silence from the launcher after which the worker shuts down. */
  livenessTimeoutMs?: number;
  /** Time the launcher gets to confirm a stop before the worker shuts down. */
  stopTimeoutMs?: number;
  /** Output a slow server connection may hold before it is dropped. */
  maxBufferedBytes?: number;
}) {
  let nextId = 1;
  const connections = new Map<
    number,
    { socket: Socket; deadline?: NodeJS.Timeout }
  >();
  // The launcher is never paused by a slow server: its pings and other
  // agents' messages share this channel. A slow connection is dropped instead.
  const send = (message: Message) => {
    if (output.writable) output.write(encode(message));
  };

  let lastPong = Date.now();
  const live = () => Date.now() - lastPong <= livenessTimeoutMs;

  const closed = Promise.withResolvers<void>();
  let shutDown = false;
  const closeServer = () => {
    clearInterval(pinger);
    server.close();
    for (const { socket, deadline } of connections.values()) {
      clearTimeout(deadline);
      socket.destroy();
    }
    connections.clear();
  };
  const shutdown = () => {
    if (shutDown) return;
    shutDown = true;
    closeServer();
    closed.resolve();
  };
  // Without the launcher, or with an agent it cannot stop, the worker ends
  // and the container restarts, which ends every agent process.
  const stall = (reason: string) => {
    if (shutDown) return;
    log(`${reason}; shutting down so the container restarts`);
    shutdown();
  };

  let seq = 0;
  const pinger = setInterval(() => {
    if (!live()) stall("the launcher stopped answering");
    else send({ type: "ping", seq: ++seq });
  }, pingIntervalMs);
  pinger.unref();

  const stopAgent = (id: number) => {
    const connection = connections.get(id);
    if (!connection || connection.deadline) return;
    send({ type: "stop", id });
    connection.deadline = setTimeout(
      () => stall(`launch ${id}: the launcher did not confirm the stop`),
      stopTimeoutMs,
    );
    connection.deadline.unref();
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
          if (message.type === "health") {
            answered = true;
            socket.end(encode({ type: live() ? "healthy" : "unhealthy" }));
            return;
          }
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
          connections.set(id, { socket });
          log(`launch ${id}: role ${role}, provider ${provider}`);
          send({
            type: "launch",
            id,
            role,
            command: target.command,
            args: target.args,
            cwd: resolve(workspace),
          });
        } else if (message.type === "stdin" && isData(message.data)) {
          send({ type: "stdin", id, data: message.data });
        } else if (message.type === "stop") {
          stopAgent(id);
        } else {
          socket.destroy();
        }
      },
      () => socket.destroy(),
    );
    // A connection that ends before the agent exited stops the agent.
    socket.once("close", () => {
      if (id !== undefined) stopAgent(id);
    });
  });

  readMessages(
    input,
    (message) => {
      if (message.type === "pong") {
        lastPong = Date.now();
        return;
      }
      const connection = isId(message.id)
        ? connections.get(message.id)
        : undefined;
      if (!connection) return;
      const { socket } = connection;
      const { id, ...reply } = message;
      if (message.type === "stdout" || message.type === "stdout_end") {
        if (!socket.writable) return;
        socket.write(encode(reply as Message));
        if (socket.writableLength > maxBufferedBytes) {
          log(`launch ${id}: the server is not reading; dropping it`);
          socket.destroy();
        }
      } else if (isExit(message) || message.type === "stop_failed") {
        clearTimeout(connection.deadline);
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
    /** Resolves when the launcher channel ends or the launcher stalls. */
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

type Agent = {
  started: Promise<Started | undefined>;
  /** Pending stdin writes, kept apart so a stop never waits for them. */
  writing: Promise<void>;
  queuedBytes: number;
  stopping: boolean;
  /** Its exit has been reported. */
  done: boolean;
};

function withDeadline<T>(promise: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Deadline exceeded")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Starts and stops agent processes on request from `serveWorker`. */
export function runLauncher({
  channel: { input, output },
  launch = launchLocalAgent,
  prepare = async (cwd) => cwd,
  log = () => {},
  stopTimeoutMs = 5_000,
  maxQueuedBytes = 16 * 1024 * 1024,
  onStopFailed = () => {},
}: {
  channel: Channel;
  launch?: AgentLauncher;
  /** Prepares the workspace and returns the directory to start in. */
  prepare?: (cwd: string) => Promise<string>;
  log?: Log;
  /** Time an agent gets to stop before the launcher gives up on it. */
  stopTimeoutMs?: number;
  /** Stdin an agent may leave unread before it is stopped. */
  maxQueuedBytes?: number;
  /** Called after an agent could not be stopped; the process should exit. */
  onStopFailed?: () => void;
}) {
  const agents = new Map<number, Agent>();
  const stops = new Map<number, Promise<void>>();
  // Launches start one at a time, in the order they arrive.
  let launching: Promise<unknown> = Promise.resolve();
  // Set once an agent could not be stopped: nothing starts beside it.
  let broken = false;
  const send = async (message: Message) => {
    if (!output.writable) return;
    if (!output.write(encode(message))) await drained(output);
  };

  function finish(id: number, agent: Agent, exit: AgentExit) {
    agent.done = true;
    agents.delete(id);
    void send({ type: "exit", id, ...exit });
  }

  async function start(id: number, message: Message) {
    const agent = agents.get(id);
    if (!agent) return undefined;
    // Never overlap a new agent with an earlier one that is still stopping.
    for (;;) {
      const earlier = [...stops].filter(([other]) => other < id);
      if (earlier.length === 0) break;
      await Promise.all(earlier.map(([, stopped]) => stopped));
    }
    // A stop that arrived before the start reports the exit itself.
    if (agent.stopping) return undefined;
    const { role, command, args, cwd } = message;
    try {
      if (broken) throw new Error("An earlier agent could not be stopped");
      // Nor with an earlier agent that is still running.
      if ([...agents.keys()].some((other) => other < id))
        throw new Error("Another agent is still running");
      if (
        !isName(role) ||
        typeof command !== "string" ||
        !Array.isArray(args) ||
        !args.every((arg) => typeof arg === "string") ||
        typeof cwd !== "string"
      )
        throw new Error("Invalid launch");
      const child = launch({
        role,
        agentCommand: command,
        args,
        cwd: await prepare(cwd),
      });
      void (async () => {
        try {
          for await (const chunk of child.stdout)
            for (const data of dataChunks(chunk))
              await send({ type: "stdout", id, data });
        } catch {
          // The stream is destroyed while stopping.
        }
        void send({ type: "stdout_end", id });
      })();
      return { child, writer: child.stdin.getWriter() };
    } catch (error) {
      log(
        `launch ${id}: could not start the agent: ${(error as Error).message}`,
      );
      void send({ type: "stdout_end", id });
      finish(id, agent, spawnFailed);
      return undefined;
    }
  }

  function write(id: number, agent: Agent, bytes: Buffer) {
    if (agent.stopping || agent.done) return;
    if (agent.queuedBytes + bytes.length > maxQueuedBytes) {
      log(`launch ${id}: the agent is not reading its input; stopping it`);
      stop(id);
      return;
    }
    agent.queuedBytes += bytes.length;
    agent.writing = agent.writing.then(async () => {
      try {
        const started = await agent.started;
        if (started && !agent.stopping) await started.writer.write(bytes);
      } catch {
        // The agent exited or is being stopped.
      } finally {
        agent.queuedBytes -= bytes.length;
      }
    });
  }

  function stop(id: number) {
    const agent = agents.get(id);
    if (!agent || agent.stopping || agent.done) return;
    agent.stopping = true;
    // Chained on the start only: stopping the process destroys its stdin,
    // which releases any write still waiting for the agent to read.
    const stopped = agent.started
      .then(async (started) => {
        if (agent.done) return;
        if (!started) return finish(id, agent, spawnFailed);
        try {
          finish(
            id,
            agent,
            await withDeadline(started.child.stop(), stopTimeoutMs),
          );
        } catch {
          log(`launch ${id}: could not stop the agent process tree`);
          broken = true;
          agent.done = true;
          await send({ type: "stop_failed", id });
          onStopFailed();
        }
      })
      .finally(() => {
        agents.delete(id);
        stops.delete(id);
      });
    stops.set(id, stopped);
  }

  const done = Promise.withResolvers<void>();
  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    for (const id of agents.keys()) stop(id);
    void Promise.all(stops.values()).then(() => {
      output.end();
      done.resolve();
    });
  };
  readMessages(
    input,
    (message) => {
      if (ending) return;
      if (message.type === "ping") {
        void send({ type: "pong", seq: message.seq });
        return;
      }
      if (!isId(message.id)) return;
      const id = message.id;
      if (message.type === "launch" && !agents.has(id)) {
        const agent: Agent = {
          started: Promise.resolve(undefined),
          writing: Promise.resolve(),
          queuedBytes: 0,
          stopping: false,
          done: false,
        };
        agents.set(id, agent);
        agent.started = launching.then(() => start(id, message));
        launching = agent.started;
        return;
      }
      const agent = agents.get(id);
      if (!agent) return;
      if (message.type === "stdin" && isData(message.data)) {
        write(id, agent, Buffer.from(message.data, "base64"));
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

/**
 * Starts each agent as `uid:gid` without capabilities, through this file's
 * `agent` mode, from a launcher that keeps CAP_SETUID and CAP_SETGID.
 */
export function agentLauncher({
  workspaceRoot,
  uid,
  gid,
  worker = fileURLToPath(import.meta.url),
}: {
  workspaceRoot: string;
  uid: number;
  gid: number;
  worker?: string;
}): AgentLauncher {
  return ({ role, agentCommand, args = [], cwd }) => {
    if (agentCommand === undefined)
      throw new Error("A local launch needs an agent command");
    return launchLocalAgent({
      role,
      cwd: "/",
      agentCommand: "setpriv",
      args: [
        `--reuid=${uid}`,
        `--regid=${gid}`,
        "--clear-groups",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--",
        process.execPath,
        worker,
        "agent",
        workspaceRoot,
        cwd,
        agentCommand,
        ...args,
      ],
    });
  };
}

function findExecutable(command: string) {
  if (command.includes("/")) return command;
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, command);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  throw new Error(`${command} was not found on PATH`);
}

/** `agent` mode: enter the workspace and become the agent. */
async function execAgent([root, cwd, command, ...args]: string[]) {
  if (root === undefined || cwd === undefined || command === undefined)
    throw new Error("usage: worker.js agent <root> <cwd> <command> [args...]");
  await prepareWorkspace(root, cwd);
  process.chdir(cwd);
  // getcwd() reports the directory actually entered, after any symlink swap.
  if (!insideRoot(await realpath(root), process.cwd()))
    throw new Error("The workspace resolves outside the workspace root");
  if (!process.execve) throw new Error("process.execve is unavailable");
  process.execve(findExecutable(command), [command, ...args], process.env);
}

/** `health` mode: succeeds only while the worker and its launcher answer. */
async function checkHealth(socketPath: string) {
  const socket = connect(socketPath);
  socket.setTimeout(4_000, () => socket.destroy());
  const reply = await new Promise<string>((done) => {
    socket.on("error", () => done("error"));
    socket.once("close", () => done("closed"));
    readMessages(
      socket,
      ({ type }) => done(type),
      () => done("invalid"),
    );
    socket.write(encode({ type: "health" }));
  });
  socket.destroy();
  return reply === "healthy";
}

async function main(mode: string | undefined) {
  const log: Log = (text) => process.stderr.write(`worker ${mode}: ${text}\n`);
  const channel = { input: process.stdin, output: process.stdout };
  const socketPath =
    process.env.SB_WORKER_SOCKET ?? "/run/sb-worker/worker.sock";
  const workspaceRoot = process.env.SB_WORKER_WORKSPACE_ROOT ?? "/workspace";
  if (mode === "agent") {
    try {
      await execAgent(process.argv.slice(3));
    } catch (error) {
      log((error as Error).message);
      process.exit(126);
    }
  }
  if (mode === "health") process.exit((await checkHealth(socketPath)) ? 0 : 1);
  if (mode === "launch") {
    await runLauncher({
      channel,
      log,
      launch: agentLauncher({ workspaceRoot, uid: 10001, gid: 10001 }),
      // Nothing else can stop that agent: end the container instead.
      onStopFailed: () => process.exit(1),
    });
    process.exit(0);
  }
  if (mode !== "serve") {
    log("usage: worker.js serve|launch|agent|health");
    process.exit(2);
  }
  // Create the socket without access for others from the start.
  process.umask(0o117);
  const providersFile =
    process.env.SB_WORKER_PROVIDERS_FILE ?? "/etc/secondbrain/providers.json";
  const worker = await serveWorker({
    socketPath,
    providers: parseProviders(
      JSON.parse(await readFile(providersFile, "utf8")),
    ),
    workspaceRoot,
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
  if (!stopping) log("the launcher exited or stalled");
  // A lost launcher restarts the whole container, which ends every agent.
  process.exit(stopping ? 0 : 1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(process.argv[2]);
