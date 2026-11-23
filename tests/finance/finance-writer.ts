import { once } from "node:events";
import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

const source = new URL("../../src/", import.meta.url);
// The worker runs TypeScript directly, outside Vitest's resolver.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith(source.href) &&
      specifier.startsWith(".") &&
      specifier.endsWith(".js")
    ) {
      return nextResolve(specifier.replace(/\.js$/, ".ts"), context);
    }
    return nextResolve(specifier, context);
  },
});
const { openDatabase }: typeof import("../../src/server/data/db.js") =
  await import(new URL("server/data/db.ts", source).href);
const { recordMovement }: typeof import("../../src/server/data/finance.js") =
  await import(new URL("server/data/finance.ts", source).href);
const { DataError }: typeof import("../../src/server/data/shared.js") =
  await import(new URL("server/data/shared.ts", source).href);
hooks.deregister();

if (!parentPort) throw new Error("The finance writer requires a worker thread");
const { filename, request } = workerData as {
  filename: string;
  request: unknown;
};
const db = openDatabase(filename);
try {
  const start = once(parentPort, "message");
  parentPort.postMessage("ready");
  await start;
  parentPort.postMessage(recordMovement(db, request));
} catch (error) {
  if (!(error instanceof DataError)) throw error;
  parentPort.postMessage({ code: error.code });
} finally {
  db.$client.close();
}
