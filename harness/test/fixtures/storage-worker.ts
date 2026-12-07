// Process fault hooks live only in test code, never in production configuration.
import { writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { SQLiteStore } from "../../src/persistence/index.js";
import { HarnessError } from "../../src/contract/index.js";
import { atomicWrites, batch, write } from "./storage.js";

const [path, phase, operationID, epochArgument] = process.argv.slice(2) as [string, string, string, string?];
const store = new SQLiteStore(path, epochArgument === undefined ? {} : { coordinatorEpoch: Number(epochArgument) });
function report(data: unknown): void { writeSync(1, `${JSON.stringify(data)}\n`); }
if (phase === "cas" || phase === "takeover") {
  report({ phase: "ready", pid: process.pid, coordinatorEpoch: store.coordinatorEpoch });
  process.once("message", () => {
    try {
      const proof = store.commit(batch(operationID, [write("UPDATE runs SET revision=revision+1, epoch=epoch+1 WHERE id=? AND revision=? AND epoch=?", ["run-1", 0, 0])]));
      report({ phase: "result", pid: process.pid, accepted: true, proof });
    } catch (error) {
      report({ phase: "result", pid: process.pid, accepted: false, code: error instanceof HarnessError ? error.info.code : "UNEXPECTED" });
    }
    store.close();
    process.disconnect();
  });
} else {
  const original = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql: string) {
    if (sql === "COMMIT" && phase === "before") stopAtBoundary();
    const value = original.call(this, sql);
    if (sql === "COMMIT" && phase === "after") stopAtBoundary();
    return value;
  };
  store.commit(batch(operationID, atomicWrites()));
  throw new Error("Crash boundary was not reached");
}

function stopAtBoundary(): never {
  report({ phase, pid: process.pid, operationID });
  // Parent kills the process after observing the exact SQLite boundary.
  while (true) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
