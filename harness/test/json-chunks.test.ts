import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { canonicalJson, copyJson } from "../src/contract/index.js";
import { canonicalJsonChunks, canonicalJsonDigest } from "../src/contract/json-chunks.js";
import { setWholeJsonLimitForTest } from "../src/contract/json.js";

test("canonical JSON chunks match the existing encoding across Unicode and escape boundaries", () => {
  const paired = "a".repeat(8191) + "😀" + "b".repeat(8191) + "\ud800";
  const data = { z: [null, true, false, -0, 1.25e-6, "\n\t\"\\", paired], "界😀": { b: "é", a: "\udfff" } };
  const chunks = [...canonicalJsonChunks(data)];
  assert.ok(chunks.every(chunk => chunk.byteLength > 0 && chunk.byteLength <= 65_536));
  assert.equal(Buffer.concat(chunks).toString("utf8"), canonicalJson(data));
  assert.equal(createHash("sha256").update(Buffer.concat(chunks)).digest("hex"), createHash("sha256").update(canonicalJson(data)).digest("hex"));
  assert.equal(canonicalJsonDigest(data), createHash("sha256").update(canonicalJson(data)).digest("hex"));
});

test("chunks are bounded and preserve a snapshot across caller mutation", () => {
  const data = { nested: { value: "界".repeat(90_000) }, values: [1, 2] };
  const expected = canonicalJson(copyJson(data));
  const encoded = canonicalJsonChunks(data);
  data.nested.value = "changed";
  data.values.push(3);
  const chunks = [...encoded];
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.byteLength <= 65_536));
  assert.equal(Buffer.concat(chunks).toString("utf8"), expected);
  assert.equal(Buffer.concat([...encoded]).toString("utf8"), expected);
});

test("chunks reject the same invalid objects as the regular JSON boundary", () => {
  const cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
  const accessor = Object.defineProperty({}, "secret", { enumerable: true, get: () => { throw new Error("getter invoked"); } });
  for (const value of [cyclic, accessor, [1, , 3], Number.POSITIVE_INFINITY]) {
    assert.throws(() => canonicalJsonChunks(value), { name: "HarnessError" });
  }
});

test("chunks encode deeply nested objects without a recursive encoder stack", () => {
  let value: unknown = null;
  for (let i = 0; i < 12_000; i++) value = { x: value };
  const bytes = Buffer.concat([...canonicalJsonChunks(value)]).toString("utf8");
  assert.equal(bytes, '{"x":'.repeat(12_000) + "null" + "}".repeat(12_000));
  assert.equal(canonicalJsonDigest(value), createHash("sha256").update(bytes).digest("hex"));
});

test("test-only whole-encoding guard catches a large assembled object while chunking remains available", () => {
  const value = { pieces: Array.from({ length: 1_000 }, (_, index) => `${index}:` + "界".repeat(80)) };
  const expected = createHash("sha256").update(canonicalJson(value)).digest("hex");
  const release = setWholeJsonLimitForTest(65_536);
  try {
    assert.throws(() => canonicalJson(value), /Whole JSON encoding exceeds the test-only limit/);
    assert.equal(canonicalJsonDigest(value), expected);
    for (const chunk of canonicalJsonChunks(value)) assert.ok(chunk.byteLength <= 65_536);
  } finally { release(); }
  assert.equal(createHash("sha256").update(canonicalJson(value)).digest("hex"), expected);
});

test("a bounded stringify probe detects a large single-string encoding but permits chunks", () => {
  const value = "界😀".repeat(40_000), stringify = JSON.stringify;
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    const encoded = stringify(...args);
    if (typeof encoded === "string" && Buffer.byteLength(encoded, "utf8") > 65_536) throw new Error("Whole stringify exceeds the test-only limit");
    return encoded;
  }) as typeof JSON.stringify;
  try {
    assert.throws(() => JSON.stringify(value), /Whole stringify exceeds the test-only limit/);
    assert.ok([...canonicalJsonChunks(value)].every(chunk => chunk.byteLength <= 65_536));
  } finally { JSON.stringify = stringify; }
});
