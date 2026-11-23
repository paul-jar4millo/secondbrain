import pino from "pino";
import { ConfigError, loadConfig, type ServerConfig } from "./config.js";
import { buildServer } from "./runtime.js";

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
  let app: Awaited<ReturnType<typeof buildServer>>;
  try {
    app = await buildServer(config, { logger });
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      logger.error({ err: error }, "Failed to initialize server stores");
    }
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "Shutting down server");
    try {
      await app.close();
    } catch (error) {
      logger.error({ err: error }, "Error while closing server");
      process.exitCode = 1;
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
    shuttingDown = true;
    logger.error({ err: error }, "Failed to start server");
    await app.close();
    process.exitCode = 1;
  }
}

void main();
