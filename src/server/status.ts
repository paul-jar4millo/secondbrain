import {
  AlertChannelError,
  type AlertEvent,
  type Alerter,
  type AlertSeverity,
} from "./alerts.js";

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
  /** Short machine code; the only free field that is sent in alerts. */
  code?: string;
  /** Shown in `/status` only, never sent in alerts. */
  message?: string;
  /** Shown in `/status` only, never sent in alerts. */
  details?: Record<string, unknown>;
  since?: string;
}

export interface ReportOptions {
  /** `false` updates `/status` only; a silent recovery also ends the incident. */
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
  alerters?: readonly Alerter[];
  logger?: StatusLogger;
  now?: () => Date;
  /** Minimum time between two alerts for one component on one channel, except escalations. */
  cooldownMs?: number;
  /** First retry delay after a failed delivery; doubles up to `retryMaxMs`. */
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface DeliveryFailure {
  channel: string;
  code: string;
  status?: number;
}

export const ALERTS_COMPONENT = "alerts";

const identifier = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const rank: Record<AlertSeverity, number> = {
  resolved: 0,
  degraded: 1,
  paused: 2,
  down: 3,
};

/** What one channel has received for one component. */
interface ChannelTrack {
  delivered?: AlertSeverity;
  /** Codes delivered at that severity, so each one alerts once per incident. */
  codes: Set<string | undefined>;
  lastSentAt?: number;
  failures: number;
  timer?: NodeJS.Timeout;
}

/** The alert a component should be in on every channel, and each channel's progress. */
interface Incident {
  desired?: AlertEvent;
  channels: Map<string, ChannelTrack>;
  queue: Promise<void>;
}

function cloneStatus(status: ComponentStatus): ComponentStatus {
  const copy: ComponentStatus = { ...status };
  if (status.details !== undefined) {
    copy.details = { ...status.details };
  }
  return copy;
}

function isSatisfied(track: ChannelTrack, event: AlertEvent): boolean {
  if (event.severity === "resolved")
    return track.delivered === "resolved" || track.delivered === undefined;
  return track.delivered === event.severity && track.codes.has(event.code);
}

export class StatusRegistry {
  private readonly components = new Map<string, ComponentStatus>();
  private readonly incidents = new Map<string, Incident>();
  private readonly deliveries = new Map<
    string,
    { seq: number; failure?: DeliveryFailure }
  >();
  private readonly alerters: readonly Alerter[];
  private readonly logger?: StatusLogger;
  private readonly now: () => Date;
  private readonly cooldownMs: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private sendSeq = 0;
  private readonly failing = new Map<string, Set<string>>();

  constructor(options: StatusRegistryOptions = {}) {
    this.alerters = [...(options.alerters ?? [])];
    this.logger = options.logger;
    this.now = options.now ?? (() => new Date());
    this.cooldownMs = options.cooldownMs ?? 60_000;
    this.retryBaseMs = options.retryBaseMs ?? 5_000;
    this.retryMaxMs = options.retryMaxMs ?? 600_000;
  }

  /**
   * Updates the component at once. The returned promise settles when the
   * delivery this report started has run; it never rejects, and retries
   * continue in the background.
   */
  report(
    name: string,
    input: ComponentReportInput,
    options: ReportOptions = {},
  ): Promise<void> {
    if (!identifier.test(name) || (input.code && !identifier.test(input.code)))
      throw new RangeError("Component names and codes must be short slugs");
    const previous = this.components.get(name);
    const nowIso = this.now().toISOString();
    const status = this.storeComponent(name, input, nowIso, previous);
    if (name === ALERTS_COMPONENT) return Promise.resolve();

    const unhealthy =
      status.state === "degraded" ||
      status.state === "paused" ||
      status.state === "down";
    if (
      status.state === "disabled" ||
      (options.notify === false && !unhealthy)
    ) {
      this.endIncident(name);
      return Promise.resolve();
    }
    if (options.notify === false) return Promise.resolve();

    const incident = this.incident(name);
    const current = incident.desired?.severity;
    const severity: AlertSeverity = unhealthy
      ? (status.state as "degraded" | "paused" | "down")
      : "resolved";
    const unchanged =
      severity === "resolved"
        ? !current || current === "resolved"
        : severity === current && status.code === incident.desired?.code;
    if (unchanged) return incident.queue;
    incident.desired = {
      component: name,
      severity,
      ...(severity === "resolved"
        ? { previousState: current as ComponentState }
        : previous && { previousState: previous.state }),
      ...(status.code !== undefined && { code: status.code }),
      timestamp: nowIso,
    };
    return this.schedule(name, incident);
  }

  /**
   * Marks `component` degraded because `key` (for example a tool name)
   * failed unexpectedly. It recovers once every failing key has succeeded.
   */
  reportFailure(component: string, code: string, key: string): Promise<void> {
    let keys = this.failing.get(component);
    if (!keys) {
      keys = new Set();
      this.failing.set(component, keys);
    }
    keys.add(key);
    return this.report(component, {
      state: "degraded",
      code,
      message: "Unexpected failure; see logs",
    });
  }

  /** Clears a failure recorded by `reportFailure` for `key`. */
  reportSuccess(component: string, key: string): Promise<void> {
    const keys = this.failing.get(component);
    if (!keys?.delete(key)) return Promise.resolve();
    if (keys.size > 0) return Promise.resolve();
    this.failing.delete(component);
    return this.report(component, { state: "ok" });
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

  /** Cancels pending retries, for shutdown. */
  close(): void {
    for (const name of this.incidents.keys()) this.endIncident(name);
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
    const next: ComponentStatus = { state: input.state, since };
    if (input.code !== undefined) next.code = input.code;
    if (input.message !== undefined) next.message = input.message;
    if (input.details !== undefined) next.details = { ...input.details };
    this.components.set(name, next);
    return next;
  }

  private incident(name: string): Incident {
    let incident = this.incidents.get(name);
    if (!incident) {
      incident = { channels: new Map(), queue: Promise.resolve() };
      this.incidents.set(name, incident);
    }
    return incident;
  }

  /** Forgets what was alerted, so the next outage alerts again. */
  private endIncident(name: string): void {
    const incident = this.incidents.get(name);
    if (!incident) return;
    for (const track of incident.channels.values()) clearTimeout(track.timer);
    // An in-flight send keeps writing to the discarded tracks.
    incident.channels = new Map();
    incident.desired = undefined;
  }

  /** Runs deliveries for one component one after another, so they stay ordered. */
  private schedule(name: string, incident: Incident): Promise<void> {
    incident.queue = incident.queue.then(() => this.deliver(name, incident));
    return incident.queue;
  }

  private async deliver(name: string, incident: Incident): Promise<void> {
    const event = incident.desired;
    if (!event) return;
    await Promise.all(
      this.alerters.map(async (alerter) => {
        let track = incident.channels.get(alerter.name);
        if (!track) {
          track = { codes: new Set(), failures: 0 };
          incident.channels.set(alerter.name, track);
        }
        if (isSatisfied(track, event)) {
          clearTimeout(track.timer);
          track.failures = 0;
          return;
        }

        const escalation =
          rank[event.severity] > rank[track.delivered ?? "resolved"];
        const wait = escalation
          ? 0
          : (track.lastSentAt ?? Number.NEGATIVE_INFINITY) +
            this.cooldownMs -
            this.now().getTime();
        if (wait > 0) {
          this.retryLater(name, incident, track, wait);
          return;
        }

        const seq = ++this.sendSeq;
        try {
          await alerter.send({ ...event });
          if (track.delivered !== event.severity) track.codes.clear();
          track.delivered = event.severity;
          track.codes.add(event.code);
          track.lastSentAt = this.now().getTime();
          track.failures = 0;
          this.recordDelivery(alerter.name, seq);
        } catch (error) {
          track.failures += 1;
          const failure: DeliveryFailure =
            error instanceof AlertChannelError
              ? {
                  channel: alerter.name,
                  code: error.code,
                  ...(error.status !== undefined && { status: error.status }),
                }
              : { channel: alerter.name, code: "send_failed" };
          this.logger?.error(
            { ...failure, component: name, severity: event.severity },
            "Alert delivery failed",
          );
          this.recordDelivery(alerter.name, seq, failure);
          const backoff = Math.min(
            this.retryBaseMs * 2 ** (track.failures - 1),
            this.retryMaxMs,
          );
          this.retryLater(name, incident, track, backoff);
        }
      }),
    );
  }

  private retryLater(
    name: string,
    incident: Incident,
    track: ChannelTrack,
    delayMs: number,
  ): void {
    clearTimeout(track.timer);
    track.timer = setTimeout(() => {
      track.timer = undefined;
      void this.schedule(name, incident);
    }, delayMs);
    track.timer.unref();
  }

  /** Keeps the alerts component on the newest result of each channel. */
  private recordDelivery(
    channel: string,
    seq: number,
    failure?: DeliveryFailure,
  ): void {
    const last = this.deliveries.get(channel);
    if (last && last.seq > seq) return;
    this.deliveries.set(channel, failure ? { seq, failure } : { seq });

    const failures = [...this.deliveries.values()].flatMap((delivery) =>
      delivery.failure ? [delivery.failure] : [],
    );
    const current = this.components.get(ALERTS_COMPONENT);
    const nowIso = this.now().toISOString();
    if (failures.length > 0) {
      this.storeComponent(
        ALERTS_COMPONENT,
        {
          state: "degraded",
          message: "Alert delivery failed; retrying",
          details: { failures },
        },
        nowIso,
        current,
      );
    } else if (current?.state === "degraded") {
      this.storeComponent(
        ALERTS_COMPONENT,
        { state: "ok", message: "Alert delivery recovered" },
        nowIso,
        current,
      );
    }
  }
}
