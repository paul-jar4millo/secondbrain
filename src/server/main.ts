import pino from "pino";
import { createAlertersFromConfig } from "./alerts.js";
import { buildApp } from "./app.js";
import { ConfigError, loadConfig, type ServerConfig } from "./config.js";
import { ALERTS_COMPONENT, StatusRegistry } from "./status.js";

async function main(): Promise<void> {
  let config: ServerConfig;
  try {
    config = loadConfig();
  } catch (error) {
    const message =
      error instanceof ConfigError ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
    return;
  }

  const logger = pino({ level: config.logLevel });
  const alerters = createAlertersFromConfig(config);
  const registry = new StatusRegistry({ alerters, logger });

  if (alerters.length === 0) {
    await registry.report(
      ALERTS_COMPONENT,
      { state: "disabled", message: "No alert channels configured" },
      { notify: false },
    );
  } else {
    await registry.report(
      ALERTS_COMPONENT,
      {
        state: "ok",
        message: `Alert channels active (${alerters.map(({ name }) => name).join(", ")})`,
      },
      { notify: false },
    );
  }

  const app = buildApp({ config, registry, logger });

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "Shutting down server");
    try {
      registry.close();
      await app.close();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "Error while closing server");
      process.exit(1);
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  try {
    const address = await app.listen({
      host: config.host,
      port: config.port,
    });
    logger.info({ address, dataDir: config.dataDir }, "Server listening");
  } catch (error) {
    logger.error({ err: error }, "Failed to start server");
    process.exitCode = 1;
  }
}

void main();
