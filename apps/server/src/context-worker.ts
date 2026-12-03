import { supportedContextSchema } from "./context-lifecycle.js";
import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { recordQQ } from "./history-provenance.js";
import { ContextCapacityError } from "./context-observability.js";
import { LibraryCapacityError } from "./context-library-assembler.js";
import { prepareLibraryQQContext } from "./context-library-prepare.js";

try {
  const db = new DatabaseSync(workerData.path as string);
  try {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=250");
    if (!supportedContextSchema(Number(db.prepare("PRAGMA user_version").get()?.user_version))) {
      throw new Error("CONTEXT_UNAVAILABLE");
    }
    const value =
      workerData.operation === "prepare"
        ? prepareLibraryQQContext(db, workerData.message, workerData.capacity, workerData.budgetBytes, true)
        : recordQQ(db, workerData.message, workerData.reply, workerData.status);
    parentPort?.postMessage({ ok: true, value });
  } finally {
    db.close();
  }
} catch (error) {
  parentPort?.postMessage({
    ok: false,
    error:
      error instanceof ContextCapacityError || error instanceof LibraryCapacityError
        ? { bytes: error.bytes, budgetBytes: error.budgetBytes, selection: error.selection }
        : undefined,
  });
}
