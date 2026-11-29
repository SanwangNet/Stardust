import { supportedContextSchema } from "./context-lifecycle.js";
import { DatabaseSync } from "node:sqlite";
import { parentPort,workerData } from "node:worker_threads";
import { prepareQQContext } from "./context-service.js";
import { recordQQ } from "./history-provenance.js";
import { ContextCapacityError } from "./context-observability.js";
try {
 const db=new DatabaseSync(workerData.path as string);
 try {db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=250"); if(!supportedContextSchema(Number(db.prepare("PRAGMA user_version").get()?.user_version)))throw new Error("CONTEXT_UNAVAILABLE");
  const value=workerData.operation==='prepare'?prepareQQContext(db,workerData.message,workerData.capacity):recordQQ(db,workerData.message,workerData.reply,workerData.status);
  parentPort?.postMessage({ok:true,value});
 } finally {db.close();}
} catch(error) {parentPort?.postMessage({ok:false,error:error instanceof ContextCapacityError ? {bytes:error.bytes,selection:error.selection} : undefined});}
