import { AlertDeliveryError, type AlertEvent, type Alerter } from "./alerts.js";

export type ComponentState = "ok" | "degraded" | "down" | "disabled";
export type OverallState = "ok" | "degraded" | "down";

export interface ComponentStatus {
  state: ComponentState;
  message?: string;
  details?: Record<string, unknown>;
  since: string;
}

export interface ComponentReportInput {
  state: ComponentState;
  message?: string;
  details?: Record<string, unknown>;
  since?: string;
}

export interface ReportOptions {
  notify?: boolean;
}

export interface StatusSnapshot {
  overall: OverallState;
  components: Record<string, ComponentStatus>;
}

export interface StatusLogger {
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface StatusRegistryOptions {
  alerter?: Alerter;
  logger?: StatusLogger;
  now?: () => Date;
}

export const ALERTS_COMPONENT = "alerts";

type UnhealthyState = "degraded" | "down";

function isUnhealthyState(state: ComponentState): state is UnhealthyState {
  return state === "degraded" || state === "down";
}

function cloneStatus(status: ComponentStatus): ComponentStatus {
  const copy: ComponentStatus = {
    state: status.state,
    since: status.since,
  };
  if (status.message !== undefined) {
    copy.message = status.message;
  }
  if (status.details !== undefined) {
    copy.details = { ...status.details };
  }
  return copy;
}

export class StatusRegistry {
  private readonly components = new Map<string, ComponentStatus>();
  private readonly activeAlerts = new Map<string, UnhealthyState>();
  private readonly alerter?: Alerter;
  private readonly logger?: StatusLogger;
  private readonly now: () => Date;

  constructor(options: StatusRegistryOptions = {}) {
    this.alerter = options.alerter;
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
  }

  async report(
    name: string,
    input: ComponentReportInput,
    options: ReportOptions = {},
  ): Promise<void> {
    const previous = this.components.get(name);
    const nowIso = this.now().toISOString();
    const status = this.storeComponent(name, input, nowIso, previous);

    if (options.notify === false || name === ALERTS_COMPONENT) {
      return;
    }

    const event = this.evaluateAlert(name, status, previous?.state, nowIso);
    if (event !== undefined) {
      await this.dispatchAlert(event);
    }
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
      if (status.state === "degraded") {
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
    return {
      overall: this.overall(),
      components,
    };
  }

  private storeComponent(
    name: string,
    input: ComponentReportInput,
    nowIso: string,
    previous: ComponentStatus | undefined,
  ): ComponentStatus {
    const since =
      input.since ??
      (previous?.state === input.state ? previous.since : nowIso);
    const next: ComponentStatus = {
      state: input.state,
      since,
    };
    if (input.message !== undefined) {
      next.message = input.message;
    }
    if (input.details !== undefined) {
      next.details = { ...input.details };
    }
    this.components.set(name, next);
    return next;
  }

  private evaluateAlert(
    name: string,
    next: ComponentStatus,
    previousState: ComponentState | undefined,
    timestamp: string,
  ): AlertEvent | undefined {
    const lastAlerted = this.activeAlerts.get(name);

    if (isUnhealthyState(next.state)) {
      if (lastAlerted === next.state) {
        return undefined;
      }
      this.activeAlerts.set(name, next.state);
      return this.buildAlertEvent(
        name,
        next.state,
        previousState,
        next,
        timestamp,
      );
    }

    if (next.state === "ok") {
      if (lastAlerted === undefined) {
        return undefined;
      }
      this.activeAlerts.delete(name);
      return this.buildAlertEvent(
        name,
        "resolved",
        lastAlerted,
        next,
        timestamp,
      );
    }

    this.activeAlerts.delete(name);
    return undefined;
  }

  private buildAlertEvent(
    component: string,
    severity: AlertEvent["severity"],
    previousState: ComponentState | undefined,
    status: ComponentStatus,
    timestamp: string,
  ): AlertEvent {
    const event: AlertEvent = {
      component,
      severity,
      timestamp,
    };
    if (previousState !== undefined) {
      event.previousState = previousState;
    }
    if (status.message !== undefined) {
      event.message = status.message;
    }
    if (status.details !== undefined) {
      event.details = { ...status.details };
    }
    return event;
  }

  private async dispatchAlert(event: AlertEvent): Promise<void> {
    if (this.alerter === undefined) {
      return;
    }

    try {
      await this.alerter.send(event);
      const currentAlerts = this.components.get(ALERTS_COMPONENT);
      if (currentAlerts?.state === "degraded") {
        this.storeComponent(
          ALERTS_COMPONENT,
          { state: "ok", message: "Alert delivery recovered" },
          this.now().toISOString(),
          currentAlerts,
        );
      }
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      this.logger?.error(
        {
          err: error,
          component: event.component,
          severity: event.severity,
        },
        "Alert delivery failed",
      );

      const details: Record<string, unknown> = {
        component: event.component,
        severity: event.severity,
      };
      if (error instanceof AlertDeliveryError) {
        details.failures = error.failures;
      }

      const currentAlerts = this.components.get(ALERTS_COMPONENT);
      this.storeComponent(
        ALERTS_COMPONENT,
        {
          state: "degraded",
          message: errorMessage,
          details,
        },
        this.now().toISOString(),
        currentAlerts,
      );
    }
  }
}
