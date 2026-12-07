import { BusinessLeaseService, type ClaimRequest, type LeaseGrant } from "../../src/execution/lease.js";
import { SQLiteStore } from "../../src/persistence/index.js";
import { existsSync, writeFileSync } from "node:fs";

type Work = { path: string; barrier: string; coordinatorEpoch: number; now: number; request: ClaimRequest | (LeaseGrant & { renewRequestID: string }); operation: "claim" | "renew" };
process.once("message", (message: Work) => {
  const clock = { now: () => message.now };
  const store = new SQLiteStore(message.path, { coordinatorEpoch: message.coordinatorEpoch, clock });
  const leases = new BusinessLeaseService(store, { clock, ttlMs: 500 });
  const commit = store.commit.bind(store);
  store.commit = input => {
    if (input.kind === `lease.${message.operation}`) {
      writeFileSync(`${message.barrier}.${process.pid}`, "ready");
      const start = Date.now(), lock = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(`${message.barrier}.release`)) {
        if (Date.now() - start > 5000) throw new Error("test barrier timed out");
        Atomics.wait(lock, 0, 0, 10);
      }
    }
    return commit(input);
  };
  process.send?.({ ready: true });
  process.once("message", () => {
    try {
      const result = message.operation === "claim" ? leases.claim(message.request as ClaimRequest) : leases.renew(message.request as LeaseGrant & { renewRequestID: string });
      process.send?.({ result }, () => { store.close(); process.disconnect?.(); });
    } catch (error) {
      const detail = error as { message?: string; info?: unknown };
      process.send?.({ error: { message: detail.message, info: detail.info } }, () => { store.close(); process.disconnect?.(); });
    }
  });
});
