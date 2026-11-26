import type { z } from "zod";
import type { Database } from "../server/data/db.js";
import { DataError } from "../server/data/shared.js";
import type { StatusRegistry } from "../server/status.js";
import { AgentCleanupError, runAcp } from "./acp.js";
import { type AgentLauncher, launchLocalAgent } from "./launcher.js";
import type { RunnerProfile } from "./profiles.js";
import {
  type delegateSchema,
  type RunFailure,
  RunStore,
  type runEventsSchema,
  type runGetSchema,
} from "./store.js";

const storeFailure = {
  code: "run_store_failed",
  message: "Could not persist the agent run. Check SQLite.",
} satisfies RunFailure;

export class AgentRunner {
  private readonly store: RunStore;
  private readonly shutdown = new AbortController();
  private pending?: Promise<void>;
  private failure?: RunFailure;
  private unavailable = false;

  constructor(
    db: Database,
    private readonly registry: StatusRegistry,
    private readonly profiles: ReadonlyMap<string, RunnerProfile>,
    private readonly mcpUrl: string | undefined,
    private readonly launch: AgentLauncher = launchLocalAgent,
  ) {
    this.store = new RunStore(db);
    // A local ACP process tree dies with the server container. A sandboxed
    // one is stopped by the agents worker as soon as its connection closes,
    // the worker only starts a new agent after earlier ones have exited, and
    // it restarts its container when it cannot stop one.
    const reconciled = this.store.reconcile({
      code: "server_restarted",
      message: "The server restarted during an agent run",
    });
    this.failure = this.store.lastFailure();
    this.report(undefined, reconciled);
  }

  delegate(job: z.infer<typeof delegateSchema>, requestedBy: string) {
    if (this.shutdown.signal.aborted || this.unavailable) {
      throw new DataError(
        "UNAVAILABLE",
        "Agent delegation is unavailable. Check service status.",
      );
    }
    const profile = this.profiles.get(job.role);
    const mcpUrl = this.mcpUrl;
    const { run, task } = this.store.reserve(job, requestedBy, () => {
      if (!mcpUrl || this.profiles.size === 0)
        throw new DataError(
          "UNAVAILABLE",
          "No agent launch profiles are configured",
        );
      if (!profile)
        throw new DataError("NOT_FOUND", "Agent launch role was not found");
      return profile.agentRef;
    });
    if (!task || !profile || !mcpUrl) return run;

    this.failure = undefined;
    // Reset alert deduplication so a failure in this run opens a fresh incident.
    this.report(run.id, false);
    const pending = runAcp({
      role: job.role,
      profile,
      mcpUrl,
      task,
      shutdown: this.shutdown.signal,
      launch: this.launch,
      started: () => this.store.started(run.id),
      append: (event) => this.store.record(run.id, event),
    })
      .then((result) => {
        this.store.finish(run.id, result);
        this.failure = result.failure;
        this.report();
      })
      .catch((error: unknown) => {
        if (error instanceof AgentCleanupError) {
          this.unavailable = true;
          this.failure = {
            code: "agent_cleanup_failed",
            message:
              "Could not stop the ACP process tree. Restart the agents container (when sandboxed), then the server container.",
          };
          this.report();
          return;
        }
        try {
          this.store.finish(run.id, {
            status: "failed",
            exitCode: null,
            failure: storeFailure,
          });
        } catch {
          this.unavailable = true;
        }
        this.failure = this.unavailable
          ? {
              ...storeFailure,
              message:
                "Could not finalize the agent run. Check SQLite and restart the server.",
            }
          : storeFailure;
        this.report();
      })
      .finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
    this.pending = pending;
    return run;
  }

  get(filter: z.infer<typeof runGetSchema>) {
    return this.store.get(filter);
  }

  events(filter: z.infer<typeof runEventsSchema>) {
    return this.store.events(filter);
  }

  async stop() {
    this.shutdown.abort();
    await this.pending;
  }

  private report(runId?: number, notify = true) {
    const details =
      runId === undefined
        ? { activity: "idle" }
        : { activity: "running", runId };
    if (!this.mcpUrl || this.profiles.size === 0) {
      void this.registry.report(
        "agents",
        {
          state: "disabled",
          message: "No agent launch profiles configured",
          details,
        },
        { notify: false },
      );
    } else if (this.failure) {
      void this.registry.report(
        "agents",
        {
          state: this.unavailable ? "down" : "degraded",
          ...this.failure,
          details,
        },
        { notify },
      );
    } else {
      void this.registry.report("agents", { state: "ok", details }, { notify });
    }
  }
}
