import { ConfigError, loadConfig, type ServerConfig } from "./config.js";
import { createServerRuntime } from "./runtime.js";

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

  const runtime = await createServerRuntime({ config });
  const { app, logger } = runtime;

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, "Shutting down server");
    try {
      await runtime.close();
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
    await runtime.close().catch((closeError: unknown) => {
      logger.error({ err: closeError }, "Error while closing server");
    });
    process.exitCode = 1;
  }
}

void main().catch((error: unknown) => {
  console.error("Failed to initialize server", error);
  process.exitCode = 1;
});
