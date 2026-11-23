import type { ServerConfig } from "./config.js";
import type { ComponentState } from "./status.js";

export type AlertSeverity = "degraded" | "down" | "resolved";

export interface AlertEvent {
  component: string;
  severity: AlertSeverity;
  previousState?: ComponentState;
  message?: string;
  details?: Record<string, unknown>;
  timestamp: string;
}

export interface Alerter {
  readonly name: string;
  send(event: AlertEvent): Promise<void>;
}

export type FetchLike = typeof fetch;

export interface HttpAlerterOptions {
  fetch?: FetchLike;
  timeoutMs?: number;
}

export interface AlertDeliveryFailure {
  alerter: string;
  error: string;
}

export class AlertDeliveryError extends Error {
  readonly failures: readonly AlertDeliveryFailure[];

  constructor(failures: readonly AlertDeliveryFailure[]) {
    const summary = failures
      .map((failure) => `${failure.alerter}: ${failure.error}`)
      .join("; ");
    super(`Alert delivery failed (${summary})`);
    this.name = "AlertDeliveryError";
    this.failures = failures;
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DISCORD_MAX_CONTENT_LENGTH = 2000;

function sanitizeHeaderValue(value: string): string {
  return value.replaceAll(/[\r\n]+/g, " ").trim();
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildRequestSignal(timeoutMs: number): AbortSignal | undefined {
  return timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
}

function formatNtfyTitle(event: AlertEvent): string {
  const status =
    event.severity === "resolved" ? "resolved" : `is ${event.severity}`;
  return sanitizeHeaderValue(`[secondbrain] ${event.component} ${status}`);
}

function ntfyPriorityFor(severity: AlertSeverity): string {
  switch (severity) {
    case "down":
      return "urgent";
    case "degraded":
      return "high";
    case "resolved":
      return "default";
  }
}

function ntfyTagsFor(severity: AlertSeverity): string {
  switch (severity) {
    case "down":
      return "rotating_light";
    case "degraded":
      return "warning";
    case "resolved":
      return "white_check_mark";
  }
}

function formatPlainTextBody(event: AlertEvent): string {
  const lines = [
    `Component: ${event.component}`,
    `Severity: ${event.severity}`,
  ];
  if (event.previousState !== undefined) {
    lines.push(`Previous state: ${event.previousState}`);
  }
  if (event.message !== undefined) {
    lines.push(`Message: ${event.message}`);
  }
  lines.push(`Timestamp: ${event.timestamp}`);
  return lines.join("\n");
}

function formatDiscordContent(event: AlertEvent): string {
  const label = event.severity.toUpperCase();
  const header = `**[${label}]** \`${event.component}\``;
  const parts = [header];
  if (event.severity === "resolved" && event.previousState !== undefined) {
    parts.push(`recovered (was ${event.previousState})`);
  }
  if (event.message !== undefined) {
    parts.push(`— ${event.message}`);
  }
  const content = parts.join(" ");
  if (content.length <= DISCORD_MAX_CONTENT_LENGTH) {
    return content;
  }
  return `${content.slice(0, DISCORD_MAX_CONTENT_LENGTH - 3)}...`;
}

export class NtfyAlerter implements Alerter {
  readonly name = "ntfy";
  private readonly url: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(url: string, options: HttpAlerterOptions = {}) {
    this.url = url;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async send(event: AlertEvent): Promise<void> {
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        Title: formatNtfyTitle(event),
        Priority: ntfyPriorityFor(event.severity),
        Tags: ntfyTagsFor(event.severity),
      },
      body: formatPlainTextBody(event),
      signal: buildRequestSignal(this.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(
        `ntfy returned HTTP ${response.status} ${response.statusText}`.trim(),
      );
    }
  }
}

export class DiscordWebhookAlerter implements Alerter {
  readonly name = "discord";
  private readonly webhookUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(webhookUrl: string, options: HttpAlerterOptions = {}) {
    this.webhookUrl = webhookUrl;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async send(event: AlertEvent): Promise<void> {
    const response = await this.fetchImpl(this.webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: formatDiscordContent(event),
      }),
      signal: buildRequestSignal(this.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(
        `Discord webhook returned HTTP ${response.status} ${response.statusText}`.trim(),
      );
    }
  }
}

export class CompositeAlerter implements Alerter {
  readonly name = "composite";
  private readonly alerters: readonly Alerter[];

  constructor(alerters: readonly Alerter[]) {
    this.alerters = [...alerters];
  }

  async send(event: AlertEvent): Promise<void> {
    if (this.alerters.length === 0) {
      return;
    }

    const results = await Promise.allSettled(
      this.alerters.map((alerter) => alerter.send(event)),
    );

    const failures: AlertDeliveryFailure[] = [];
    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const alerter = this.alerters[i];
      if (result?.status === "rejected" && alerter !== undefined) {
        failures.push({
          alerter: alerter.name,
          error: formatErrorMessage(result.reason),
        });
      }
    }

    if (failures.length > 0) {
      throw new AlertDeliveryError(failures);
    }
  }
}

export function createAlerterFromConfig(
  config: Pick<ServerConfig, "ntfyUrl" | "discordWebhookUrl">,
  options: HttpAlerterOptions = {},
): Alerter | undefined {
  const alerters: Alerter[] = [];

  if (config.ntfyUrl !== undefined) {
    alerters.push(new NtfyAlerter(config.ntfyUrl, options));
  }
  if (config.discordWebhookUrl !== undefined) {
    alerters.push(new DiscordWebhookAlerter(config.discordWebhookUrl, options));
  }

  if (alerters.length === 0) {
    return undefined;
  }
  if (alerters.length === 1) {
    return alerters[0];
  }
  return new CompositeAlerter(alerters);
}
