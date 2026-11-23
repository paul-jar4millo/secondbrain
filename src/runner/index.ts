import type { z } from "zod";
import type { Database } from "../server/data/db.js";
import { DataError } from "../server/data/shared.js";
import type { StatusRegistry } from "../server/status.js";
import { runAcp } from "./acp.js";
import { type AgentLauncher, launchLocalAgent } from "./launcher.js";
import type { RunnerProfile } from "./profiles.js";
import {
  type delegateSchema,
  type RunFailure,
  RunStore,
  type runEventsSchema,
  type runGetSchema,
} from "./store.js";

export class AgentRunner {
  private readonly store: RunStore;
  private readonly shutdown = new AbortController();
  private pending?: Promise<void>;
  private failure?: RunFailure;
  private storeFailed = false;

  constructor(
    db: Database,
    private readonly registry: StatusRegistry,
    private readonly profiles: ReadonlyMap<string, RunnerProfile>,
    private readonly mcpUrl: string | undefined,
    private readonly launch: AgentLauncher = launchLocalAgent,
  ) {
    this.store = new RunStore(db);
    this.store.reconcile({
      code: "server_restarted",
      message: "The server restarted during an agent run",
    });
    this.failure = this.store.lastFailure();
    this.report();
  }

  delegate(job: z.infer<typeof delegateSchema>, requestedBy: string) {
    if (this.shutdown.signal.aborted || this.storeFailed) {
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

    this.report(run.id);
    const pending = runAcp({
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
        if (result.status !== "interrupted" || result.failure)
          this.failure = result.failure;
        this.report();
      })
      .catch(() => {
        this.storeFailed = true;
        void this.registry.report("agents", {
          state: "down",
          code: "run_store_failed",
          message:
            "Could not persist the agent run. Check SQLite and restart the server.",
        });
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

  private report(runId?: number) {
    const details =
      runId === undefined
        ? { activity: "idle" }
        : { activity: "running", runId };
    if (this.failure) {
      void this.registry.report("agents", {
        state: "degraded",
        ...this.failure,
        details,
      });
    } else if (!this.mcpUrl || this.profiles.size === 0) {
      void this.registry.report("agents", {
        state: "disabled",
        message: "No agent launch profiles configured",
        details,
      });
    } else {
      void this.registry.report("agents", { state: "ok", details });
    }
  }
}
