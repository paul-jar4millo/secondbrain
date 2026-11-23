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
const { getTask, updateTask }: typeof import("../../src/server/data/tasks.js") =
  await import(new URL("server/data/tasks.ts", source).href);
const { DataError }: typeof import("../../src/server/data/shared.js") =
  await import(new URL("server/data/shared.ts", source).href);
hooks.deregister();

if (!parentPort) throw new Error("The task writer requires a worker thread");
const { filename, id, title } = workerData as {
  filename: string;
  id: number;
  title: string;
};
const db = openDatabase(filename);
try {
  const { revision } = getTask(db, { id });
  const start = once(parentPort, "message");
  parentPort.postMessage(revision);
  await start;
  const updated = updateTask(db, {
    id,
    expectedRevision: revision,
    patch: { title },
  });
  parentPort.postMessage({ title: updated.title, revision: updated.revision });
} catch (error) {
  if (!(error instanceof DataError)) throw error;
  parentPort.postMessage({ code: error.code });
} finally {
  db.$client.close();
}
