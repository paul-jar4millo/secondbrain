import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type StopReason,
} from "@agentclientprotocol/sdk";
import type { Task } from "../server/data/tasks.js";
import { createEventRecorder } from "./events.js";
import type { AgentLauncher } from "./launcher.js";
import type { RunnerProfile } from "./profiles.js";
import type { RunEvent, RunResult } from "./store.js";

const failures = {
  spawn_failed:
    "Could not start the configured ACP agent. Check its executable, workspace and the agents worker.",
  agent_exited:
    "The ACP agent exited with an error. Check the configured executable and login.",
  acp_failed:
    "The ACP conversation failed. Check the agent's protocol support, login and MCP connectivity.",
  acp_timeout: "The ACP agent did not finish within the time limit.",
  mcp_unsupported: "The ACP agent did not advertise HTTP MCP support.",
  model_unsupported:
    "The ACP agent did not advertise model selection for this session.",
  prompt_incomplete: "The ACP agent ended the turn without completing it.",
  worker_lost:
    "The agents worker disconnected during the run; its container restarts and ends the agent. Delegation resumes once the agents container is healthy.",
} as const;
type FailureCode = keyof typeof failures;

export class AgentCleanupError extends Error {}

function failed(code: FailureCode, exitCode: number | null): RunResult {
  return {
    status: "failed",
    exitCode,
    failure: { code, message: failures[code] },
  };
}

export async function runAcp({
  role,
  profile,
  mcpUrl,
  task,
  shutdown,
  launch,
  started,
  append,
}: {
  role: string;
  profile: RunnerProfile;
  mcpUrl: string;
  task: Task;
  shutdown: AbortSignal;
  launch: AgentLauncher;
  started: () => void;
  append: (event: RunEvent) => void;
}): Promise<RunResult> {
  if (shutdown.aborted) return { status: "interrupted", exitCode: null };
  const { cwd, token, model, permission } = profile;
  let child: ReturnType<AgentLauncher>;
  try {
    child = launch(
      profile.provider === undefined
        ? { role, cwd, agentCommand: profile.agentCommand, args: profile.args }
        : { role, cwd, provider: profile.provider },
    );
  } catch {
    return failed("spawn_failed", null);
  }

  const operation = new AbortController();
  const startupTimeout = AbortSignal.timeout(15_000);
  const startup = {
    cancellationSignal: AbortSignal.any([operation.signal, startupTimeout]),
    stopWaitingOnCancel: true,
  };
  const recorder = createEventRecorder(token, append);
  let sessionId: string | undefined;
  let recordingFailed = false;
  let acceptUpdates = false;
  const connection = client()
    .onRequest("session/request_permission", ({ params }) => {
      if (shutdown.aborted || params.sessionId !== sessionId)
        return { outcome: { outcome: "cancelled" } };
      const option =
        (permission === "allow" &&
          params.options.find(({ kind }) => kind === "allow_once")) ||
        params.options.find(({ kind }) => kind === "reject_once");
      return {
        outcome: option
          ? { outcome: "selected", optionId: option.optionId }
          : { outcome: "cancelled" },
      };
    })
    .onNotification("session/update", ({ params }) => {
      if (!acceptUpdates || params.sessionId !== sessionId || recordingFailed)
        return;
      try {
        recorder.update(params.update);
      } catch {
        recordingFailed = true;
        operation.abort();
      }
    })
    .connect(
      ndJsonStream(child.stdin, child.stdout, { maxMessageBytes: 256 * 1024 }),
    );

  let cancelTimer: NodeJS.Timeout | undefined;
  const cancel = () => {
    if (!sessionId) {
      operation.abort();
      return;
    }
    void connection.agent
      .notify("session/cancel", { sessionId })
      .catch(() => {});
    // Give the agent a brief opportunity to return the cancelled stop reason.
    cancelTimer = setTimeout(() => operation.abort(), 250);
  };
  shutdown.addEventListener("abort", cancel, { once: true });

  let failure: FailureCode | undefined;
  let reason: StopReason | undefined;
  let promptTimeout: AbortSignal | undefined;
  try {
    const initialized = await connection.agent.request(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} },
      startup,
    );
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      failure = "acp_failed";
    } else if (!initialized.agentCapabilities?.mcpCapabilities?.http) {
      failure = "mcp_unsupported";
    } else {
      const session = await connection.agent.request(
        "session/new",
        {
          cwd,
          mcpServers: [
            {
              type: "http",
              name: "secondbrain",
              url: mcpUrl,
              headers: [{ name: "Authorization", value: `Bearer ${token}` }],
            },
          ],
        },
        startup,
      );
      sessionId = session.sessionId;
      if (model) {
        const selector = session.configOptions?.find(
          ({ category, type }) => category === "model" && type === "select",
        );
        if (!selector) failure = "model_unsupported";
        else
          await connection.agent.request(
            "session/set_config_option",
            { sessionId, configId: selector.id, value: model },
            startup,
          );
      }
      if (!failure && !shutdown.aborted) {
        try {
          started();
        } catch {
          recordingFailed = true;
        }
        if (!recordingFailed) {
          acceptUpdates = true;
          promptTimeout = AbortSignal.timeout(30 * 60_000);
          const prompt =
            "Complete the task below in the configured workspace. Use Second Brain MCP for vault access. Report the outcome or any blocker.";
          const response = await connection.agent.request(
            "session/prompt",
            {
              sessionId,
              prompt: [
                {
                  type: "text",
                  text: `${prompt}\n\n# ${task.title}\n\n${task.bodyMd}`,
                },
              ],
            },
            {
              cancellationSignal: AbortSignal.any([
                operation.signal,
                promptTimeout,
              ]),
              stopWaitingOnCancel: true,
            },
          );
          reason = response.stopReason;
        }
      }
    }
  } catch (error) {
    if ((promptTimeout ?? startupTimeout).aborted) failure = "acp_timeout";
    // A peer disconnect can be the first sign of a crash. Classify it once
    // the launcher has the real exit status.
    else if (!connection.signal.aborted || error !== connection.signal.reason)
      failure = "acp_failed";
  } finally {
    shutdown.removeEventListener("abort", cancel);
    clearTimeout(cancelTimer);
    acceptUpdates = false;
    connection.close();
  }
  let exit: Awaited<ReturnType<typeof child.stop>>;
  try {
    exit = await child.stop();
  } catch {
    throw new AgentCleanupError("Could not stop the ACP process tree");
  }
  if (recordingFailed) throw new Error("Could not persist ACP events");
  recorder.flush();
  if (shutdown.aborted) return { status: "interrupted", exitCode: exit.code };
  if (exit.spawnFailed) return failed("spawn_failed", null);
  if (exit.workerLost) return failed("worker_lost", null);
  if (failure) return failed(failure, exit.code);
  if (!exit.stopped && ((exit.code !== null && exit.code !== 0) || exit.signal))
    return failed("agent_exited", exit.code);
  if (reason === undefined) return failed("acp_failed", exit.code);
  if (reason === "cancelled")
    return {
      status: "interrupted",
      exitCode: exit.code,
      failure: {
        code: "agent_cancelled",
        message: "The ACP agent cancelled the run before completing the task.",
      },
    };
  if (reason !== "end_turn") return failed("prompt_incomplete", exit.code);
  return { status: "succeeded", exitCode: exit.code };
}
