import {
  AlertChannelError,
  type AlertEvent,
  type Alerter,
  type AlertSeverity,
} from "./alerts.js";

export type ComponentState = "ok" | "degraded" | "down" | "disabled";
export type OverallState = "ok" | "degraded" | "down";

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
export const NOTES_SYNC_COMPONENT = "notes-sync";

export interface FailureInput {
  /** Short machine code, sent in alerts. */
  code: string;
  /** Fixed text without secrets or note contents; `/status` only. */
  message: string;
}

const identifier = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const rank: Record<AlertSeverity, number> = {
  resolved: 0,
  degraded: 1,
  down: 2,
};

/** What one channel has received for one component. */
interface ChannelTrack {
  delivered?: AlertSeverity;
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

function isSatisfied(track: ChannelTrack, severity: AlertSeverity): boolean {
  return (
    track.delivered === severity ||
    (severity === "resolved" && track.delivered === undefined)
  );
}

export class StatusRegistry {
  private readonly components = new Map<string, ComponentStatus>();
  private readonly incidents = new Map<string, Incident>();
  private readonly failing = new Map<string, Map<string, FailureInput>>();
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
  private closing?: Promise<void>;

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
    if (this.closing) return Promise.resolve();
    if (!identifier.test(name) || (input.code && !identifier.test(input.code)))
      throw new RangeError("Component names and codes must be short slugs");
    const previous = this.components.get(name);
    const nowIso = this.now().toISOString();
    const status = this.storeComponent(name, input, nowIso, previous);
    if (name === ALERTS_COMPONENT) return Promise.resolve();

    const unhealthy = status.state === "degraded" || status.state === "down";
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
      ? (status.state as "degraded" | "down")
      : "resolved";
    if (severity === current || (severity === "resolved" && !current)) {
      return incident.queue;
    }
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
   * Keeps `component` degraded while any source (a tool, a table) fails.
   * The usual dedupe and cooldown apply to the alerts this sends.
   */
  reportFailure(
    component: string,
    source: string,
    failure: FailureInput,
  ): Promise<void> {
    let sources = this.failing.get(component);
    if (!sources) {
      sources = new Map();
      this.failing.set(component, sources);
    }
    sources.delete(source);
    sources.set(source, { ...failure });
    return this.reportFailing(component, sources);
  }

  /** Clears a source's failure; the component recovers once none is left. */
  reportSuccess(component: string, source: string): Promise<void> {
    const sources = this.failing.get(component);
    if (!sources?.delete(source)) return Promise.resolve();
    if (sources.size > 0) return this.reportFailing(component, sources);
    this.failing.delete(component);
    return this.report(component, { state: "ok", message: "Recovered" });
  }

  private reportFailing(
    component: string,
    sources: Map<string, FailureInput>,
  ): Promise<void> {
    const latest = [...sources.values()].at(-1) as FailureInput;
    return this.report(component, {
      state: "degraded",
      code: latest.code,
      message: latest.message,
      details: { failing: [...sources.keys()] },
    });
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
    return { overall: this.overall(), components };
  }

  /** Cancels future retries and drains deliveries already queued. */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    const deliveries: Promise<void>[] = [];
    for (const incident of this.incidents.values()) {
      for (const track of incident.channels.values()) clearTimeout(track.timer);
      deliveries.push(incident.queue);
    }
    this.closing = Promise.allSettled(deliveries).then(() => undefined);
    return this.closing;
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
          track = { failures: 0 };
          incident.channels.set(alerter.name, track);
        }
        if (isSatisfied(track, event.severity)) {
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
          track.delivered = event.severity;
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
    if (this.closing) return;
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
