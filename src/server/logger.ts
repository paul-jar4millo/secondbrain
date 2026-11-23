import pino, { type DestinationStream, type Logger } from "pino";
import type { LogLevel } from "./config.js";

export const LOG_REDACT_PATHS = [
  "req.headers.authorization",
  "req.headers.cookie",
  "*.authorization",
  "*.token",
  "*.secret",
  "*.password",
  "*.webhookUrl",
  "*.ntfyUrl",
  "*.discordWebhookUrl",
] as const;

export function createLogger(
  level: LogLevel,
  destination?: DestinationStream,
): Logger {
  const options = {
    level,
    redact: {
      paths: [...LOG_REDACT_PATHS],
      censor: "[REDACTED]",
    },
  };
  return destination ? pino(options, destination) : pino(options);
}
