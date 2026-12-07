import assert from "node:assert/strict";
import { test } from "node:test";
import { copyJson, HarnessError } from "../src/contract/index.js";
import { isCopyJsonValidationError } from "../src/contract/json.js";

const invalid = (error: unknown) => error instanceof HarnessError && error.info.code === "INVALID_ARGUMENT";

test("copyJson iteratively preserves shared children without treating them as cycles", () => {
  const child = { text: "unchanged" }, copied = copyJson({ left: child, right: child }) as any;
  assert.deepEqual(copied, { left: child, right: child }); assert.notEqual(copied.left, child); assert.notEqual(copied.left, copied.right);
});

test("copyJson continues rejecting cycles, custom prototypes, accessors and sparse arrays", () => {
  const cyclic: any = {}; cyclic.self = cyclic;
  let getterCalls = 0; const accessor = Object.defineProperty({}, "value", { enumerable: true, get() { getterCalls++; return 1; } });
  const sparse = new Array(2); sparse[1] = 1;
  for (const value of [cyclic, new Date(), accessor, sparse]) assert.throws(() => copyJson(value), invalid);
  assert.equal(getterCalls, 0);
});

test("copyJson handles deeply nested legal plain JSON without recursive call-stack overflow", () => {
  const depth = 12_000; let input: any = null;
  for (let i = 0; i < depth; i++) input = { next: input };
  let copied: any = copyJson(input);
  for (let i = 0; i < depth; i++) { assert(copied && typeof copied === "object"); copied = copied.next; }
  assert.equal(copied, null);
});

test("copyJson preserves a non-stack RangeError from a snapshot resource failure", () => {
  const input = { value: "original" }, original = Object.getOwnPropertyDescriptors;
  const failure = new RangeError("injected descriptor allocation failure");
  Object.getOwnPropertyDescriptors = ((value: object) => { if (value === input) throw failure; return original(value); }) as typeof original;
  try { assert.throws(() => copyJson(input), error => error === failure); }
  finally { Object.getOwnPropertyDescriptors = original; }
});

test("only errors from this invocation's validators are classified as invalid JSON", () => {
  let old: unknown;
  try { copyJson({ value: undefined }); } catch (error) { old = error; }
  assert(isCopyJsonValidationError(old));
  const target = { value: 1 }, original = Object.getOwnPropertyDescriptors;
  Object.getOwnPropertyDescriptors = ((value: object) => { if (value === target) throw old; return original(value); }) as typeof original;
  try {
    // The stale error was branded by an earlier invocation; it must not be
    // mistaken for an error established during this one.
    assert.throws(() => copyJson(target), error => error !== old && !isCopyJsonValidationError(error));
  } finally { Object.getOwnPropertyDescriptors = original; }
});
