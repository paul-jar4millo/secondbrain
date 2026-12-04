export type ComponentState = "ok" | "degraded" | "paused" | "down" | "disabled";
export type OverallState = "ok" | "degraded" | "paused" | "down";

export interface ComponentStatus {
  state: ComponentState;
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  since: string;
}

export interface ComponentReportInput {
  state: ComponentState;
  /** Short machine code, stable enough for monitors to match on. */
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
  since?: string;
}

export interface StatusSnapshot {
  overall: OverallState;
  components: Record<string, ComponentStatus>;
}

export interface StatusRegistryOptions {
  now?: () => Date;
}

/** The notes store component, shared by the runtime and `/status`. */
export const NOTES_COMPONENT = "notes";

const identifier = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function cloneStatus(status: ComponentStatus): ComponentStatus {
  const copy: ComponentStatus = { ...status };
  if (status.details !== undefined) {
    copy.details = { ...status.details };
  }
  return copy;
}

/**
 * Current health of each component. The server pushes nothing: `/status`,
 * `status_get` and `sb status` read this snapshot, and external monitors
 * poll `/status`.
 */
export class StatusRegistry {
  private readonly components = new Map<string, ComponentStatus>();
  private readonly now: () => Date;
  private readonly failing = new Map<string, Set<string>>();

  constructor(options: StatusRegistryOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  report(name: string, input: ComponentReportInput): void {
    if (!identifier.test(name) || (input.code && !identifier.test(input.code)))
      throw new RangeError("Component names and codes must be short slugs");
    const previous = this.components.get(name);
    const nowIso = this.now().toISOString();
    const since =
      input.since ??
      (previous?.state === input.state ? previous.since : nowIso);
    const next: ComponentStatus = { state: input.state, since };
    if (input.code !== undefined) next.code = input.code;
    if (input.message !== undefined) next.message = input.message;
    if (input.details !== undefined) next.details = { ...input.details };
    this.components.set(name, next);
  }

  /**
   * Marks `component` degraded because `key` (for example a tool name)
   * failed unexpectedly. It recovers once every failing key has succeeded.
   */
  reportFailure(
    component: string,
    code: string,
    key: string,
    message = "Unexpected failure; see logs",
  ): void {
    let keys = this.failing.get(component);
    if (!keys) {
      keys = new Set();
      this.failing.set(component, keys);
    }
    keys.add(key);
    this.report(component, { state: "degraded", code, message });
  }

  /** Keys still failing for `component`, as recorded by `reportFailure`. */
  failingKeys(component: string): string[] {
    return [...(this.failing.get(component) ?? [])];
  }

  /** Clears a failure recorded by `reportFailure` for `key`. */
  reportSuccess(component: string, key: string): void {
    const keys = this.failing.get(component);
    if (!keys?.delete(key)) return;
    if (keys.size > 0) return;
    this.failing.delete(component);
    this.report(component, { state: "ok" });
  }

  getComponent(name: string): ComponentStatus | undefined {
    const status = this.components.get(name);
    return status === undefined ? undefined : cloneStatus(status);
  }

  overall(): OverallState {
    let worst: OverallState = "ok";
    for (const status of this.components.values()) {
      if (status.state === "down") {
        return "down";
      }
      if (status.state === "paused") {
        worst = "paused";
      } else if (status.state === "degraded" && worst === "ok") {
        worst = "degraded";
      }
    }
    return worst;
  }

  snapshot(): StatusSnapshot {
    const components: Record<string, ComponentStatus> = {};
    for (const [name, status] of this.components.entries()) {
      components[name] = cloneStatus(status);
    }
    return { overall: this.overall(), components };
  }
}
