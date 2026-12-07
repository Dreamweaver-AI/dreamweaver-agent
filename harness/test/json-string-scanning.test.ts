import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJson } from "../src/contract/json.js";

test("restricted JSON scans escaped and multibyte strings without changing their values", () => {
  const values = ["", "ordinary", "汉字🙂", "quote\" slash\\ newline\n tab\t", "\ud800", "\udc00",
    "x".repeat(1_000_000), "\\\"".repeat(100_000), "汉🙂\\\"".repeat(1000)];
  for (const value of values) assert.deepEqual(parseJson(JSON.stringify({ value, [value.slice(0, 8)]: [value] })), { value, [value.slice(0, 8)]: [value] });
  assert.deepEqual(parseJson('{"\\u0061":"\\uD83D\\uDE42","escaped":"\\u005c\\\""}'), { a: "🙂", escaped: '\\"' });
});

test("restricted JSON rejects invalid strings, truncation and duplicate decoded keys", () => {
  for (const source of ['"unterminated', '"trailing\\', '"bad\\q"', '"bad\\u123"', '"line\nbreak"',
    '{"a":1,"\\u0061":2}', '{"nested":{"x":1,"x":2}}', '{"a":"ok"}junk']) {
    assert.throws(() => parseJson(source), source);
  }
});
