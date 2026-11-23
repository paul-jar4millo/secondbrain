import type { ServerConfig } from "./config.js";
import type { ComponentState } from "./status.js";

export type AlertSeverity = "degraded" | "paused" | "down" | "resolved";

/**
 * What leaves the server. It holds only allowlisted fields: the component
 * name, states, a short machine code and a timestamp. Component messages and
 * details stay in `/status`, so private note data and Git output never reach
 * an alert provider.
 */
export interface AlertEvent {
  component: string;
  severity: AlertSeverity;
  previousState?: ComponentState;
  code?: string;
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

export type AlertFailureCode = "http_error" | "timeout" | "network_error";

/** A channel failure that carries no URL, header or response body. */
export class AlertChannelError extends Error {
  constructor(
    readonly channel: string,
    readonly code: AlertFailureCode,
    readonly status?: number,
  ) {
    super(
      `${channel} alert delivery failed: ${code}${status ? ` ${status}` : ""}`,
    );
    this.name = "AlertChannelError";
  }
}

const DEFAULT_TIMEOUT_MS = 10_000;

function formatNtfyTitle(event: AlertEvent): string {
  const status =
    event.severity === "resolved" ? "resolved" : `is ${event.severity}`;
  return `[secondbrain] ${event.component} ${status}`;
}

function ntfyPriorityFor(severity: AlertSeverity): string {
  switch (severity) {
    case "down":
      return "urgent";
    case "paused":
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
    case "paused":
      return "pause_button";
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
  if (event.code !== undefined) {
    lines.push(`Code: ${event.code}`);
  }
  lines.push(`Timestamp: ${event.timestamp}`, "Details: see /status");
  return lines.join("\n");
}

function formatDiscordContent(event: AlertEvent): string {
  const label = event.severity.toUpperCase();
  const parts = [`**[${label}]** \`${event.component}\``];
  if (event.severity === "resolved" && event.previousState !== undefined) {
    parts.push(`recovered (was ${event.previousState})`);
  }
  if (event.code !== undefined) {
    parts.push(`— ${event.code}`);
  }
  return parts.join(" ");
}

/** Posts to a channel and maps any failure to a code without the URL. */
async function post(
  channel: string,
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<void> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      method: "POST",
      signal: timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    throw new AlertChannelError(
      channel,
      timedOut ? "timeout" : "network_error",
    );
  }
  if (!response.ok) {
    throw new AlertChannelError(channel, "http_error", response.status);
  }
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

  send(event: AlertEvent): Promise<void> {
    return post(
      this.name,
      this.fetchImpl,
      this.url,
      {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          Title: formatNtfyTitle(event),
          Priority: ntfyPriorityFor(event.severity),
          Tags: ntfyTagsFor(event.severity),
        },
        body: formatPlainTextBody(event),
      },
      this.timeoutMs,
    );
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

  send(event: AlertEvent): Promise<void> {
    return post(
      this.name,
      this.fetchImpl,
      this.webhookUrl,
      {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: formatDiscordContent(event) }),
      },
      this.timeoutMs,
    );
  }
}

export function createAlertersFromConfig(
  config: Pick<ServerConfig, "ntfyUrl" | "discordWebhookUrl">,
  options: HttpAlerterOptions = {},
): Alerter[] {
  const alerters: Alerter[] = [];
  if (config.ntfyUrl !== undefined) {
    alerters.push(new NtfyAlerter(config.ntfyUrl, options));
  }
  if (config.discordWebhookUrl !== undefined) {
    alerters.push(new DiscordWebhookAlerter(config.discordWebhookUrl, options));
  }
  return alerters;
}
