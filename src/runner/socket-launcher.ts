import { connect } from "node:net";
import {
  ReadableStream,
  type ReadableStreamDefaultController,
  WritableStream,
} from "node:stream/web";
import type { AgentExit, AgentLauncher } from "./launcher.js";
import {
  dataChunks,
  drained,
  encode,
  isData,
  isExit,
  readMessages,
} from "./protocol.js";

/**
 * Starts agents through the agents worker's control socket instead of as
 * local processes. Each launch uses its own connection (see protocol.ts), so
 * a launch after an agents container restart simply connects again.
 *
 * The worker restarts its container whenever it cannot confirm that an agent
 * stopped, so a connection that ends without an exit reports `workerLost`
 * instead of failing the cleanup. `stopTimeoutMs` covers a worker that stays
 * connected but never answers; it is longer than the worker's own deadlines.
 */
export function createSocketLauncher(
  socketPath: string,
  { stopTimeoutMs = 15_000 }: { stopTimeoutMs?: number } = {},
): AgentLauncher {
  return ({ role, provider, cwd }) => {
    if (provider === undefined)
      throw new Error("A sandboxed launch needs a provider");
    const socket = connect(socketPath);
    let stdout: ReadableStreamDefaultController<Uint8Array> | undefined;
    let stdoutOpen = true;
    const closeStdout = () => {
      if (!stdoutOpen) return;
      stdoutOpen = false;
      stdout?.close();
    };
    let exit: AgentExit | undefined;
    const exited = Promise.withResolvers<AgentExit>();
    // stop() observes the rejection; keep it from being reported as unhandled.
    exited.promise.catch(() => {});
    const finish = (result: AgentExit) => {
      if (exit) return;
      exit = result;
      closeStdout();
      exited.resolve(result);
    };

    let connected = false;
    socket.once("connect", () => {
      connected = true;
    });
    // Every failure ends in "close", which settles the exit below.
    socket.on("error", () => {});
    socket.once("close", () => {
      closeStdout();
      finish({
        code: null,
        signal: null,
        // An unreachable worker never started the agent.
        spawnFailed: !connected,
        stopped: false,
        ...(connected && { workerLost: true }),
      });
    });
    readMessages(
      socket,
      (message) => {
        if (message.type === "stdout" && isData(message.data)) {
          if (stdoutOpen) stdout?.enqueue(Buffer.from(message.data, "base64"));
        } else if (message.type === "stdout_end") {
          closeStdout();
        } else if (isExit(message)) {
          finish({
            code: message.code as number | null,
            signal: message.signal as NodeJS.Signals | null,
            spawnFailed: message.spawnFailed as boolean,
            stopped: message.stopped as boolean,
          });
          socket.end();
        } else {
          // "stop_failed" or a protocol violation: the exit stays unconfirmed
          // and the worker restarts its container.
          socket.destroy();
        }
      },
      () => socket.destroy(),
    );
    socket.write(encode({ type: "launch", role, provider, workspace: cwd }));

    return {
      stdin: new WritableStream<Uint8Array>({
        // Resolving only once the socket drains gives the ACP connection
        // backpressure; frames stay below the protocol's line limit.
        async write(chunk) {
          for (const data of dataChunks(chunk)) {
            if (!socket.writable) return;
            if (!socket.write(encode({ type: "stdin", data })))
              await drained(socket);
          }
        },
      }),
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          stdout = controller;
        },
        // The ACP connection cancels its reader when it closes.
        cancel() {
          stdoutOpen = false;
        },
      }),
      async stop() {
        if (!exit && socket.writable) socket.write(encode({ type: "stop" }));
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            exited.promise,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("The agents worker did not stop")),
                stopTimeoutMs,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
          socket.destroy();
        }
      },
    };
  };
}
