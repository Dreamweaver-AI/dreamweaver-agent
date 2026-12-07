import test from "node:test";
import assert from "node:assert/strict";
import { LeaseClock } from "../src/capacity/lease-clock.js";

test("disconnect fences new operations while the in-flight context survives until its conservative deadline", () => {
  let time = 100;
  const lease = new LeaseClock(100, 100, 10, () => time);
  assert.equal(lease.canOperate(), true);
  lease.disconnect();
  assert.equal(lease.canOperate(), false);
  assert.equal(lease.signal.aborted, false);
  time = 190;
  assert.equal(lease.canOperate(), false);
  assert.equal(lease.signal.aborted, true);
  assert.equal(lease.confirmRenewal(180, 100), false);
});

test("only a confirmed renewal extends the deadline, from its send time", () => {
  let time = 0;
  const lease = new LeaseClock(0, 100, 10, () => time);
  time = 30;
  assert.equal(lease.confirmRenewal(20, 100), true);
  time = 109;
  assert.equal(lease.canOperate(), true);
  time = 110;
  assert.equal(lease.canOperate(), false);
  assert.equal(lease.signal.aborted, true);
});

test("reconnection needs verification and cannot revive a context expired while awaiting it", async () => {
  let time = 0;
  const lease = new LeaseClock(0, 100, 10, () => time);
  lease.disconnect();
  let resolve!: (valid: boolean) => void;
  const reconnect = lease.reconnect(() => new Promise<boolean>(r => { resolve = r; }));
  assert.equal(lease.canOperate(), false);
  time = 90;
  resolve(true);
  assert.equal(await reconnect, false);
  assert.equal(lease.signal.aborted, true);
  assert.equal(await lease.reconnect(async () => true), false);
});

test("a later disconnect invalidates an in-flight verification", async () => {
  const lease = new LeaseClock(0, 100, 10, () => 1);
  lease.disconnect();
  let resolve!: (valid: boolean) => void;
  const reconnect = lease.reconnect(() => new Promise<boolean>(r => { resolve = r; }));
  lease.disconnect();
  resolve(true);
  assert.equal(await reconnect, false);
  assert.equal(lease.canOperate(), false);
  assert.equal(await lease.reconnect(async () => true), true);
  lease.abort();
  assert.equal(lease.canOperate(), false);
});

test("a rejected revalidation permanently aborts the original context", async () => {
  const lease = new LeaseClock(0, 100, 10, () => 1);
  lease.disconnect();
  assert.equal(await lease.reconnect(async () => false), false);
  assert.equal(lease.signal.aborted, true);
  assert.equal(lease.confirmRenewal(1, 100), false);
  assert.equal(await lease.reconnect(async () => true), false);
});
