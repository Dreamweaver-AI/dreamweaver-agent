import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, parseJson } from "../src/contract/json.js";
import { InternalCanonicalJsonDecoder } from "../src/contract/json-stream.js";

function decode(source: Uint8Array, chunkSize = 1, limit?: number) {
  const decoder = new InternalCanonicalJsonDecoder(limit);
  for (let i = 0; i < source.length; i += chunkSize) decoder.write(source.subarray(i, i + chunkSize));
  return decoder.finish();
}
const bytes = (source: string) => Buffer.from(source, "utf8");

test("canonical JSON stream preserves split UTF-8, escapes, surrogate code units and safe object keys", () => {
  const value = JSON.parse('{"__proto__":{"x":1},"multibyte":"界😀\\n\\ud800","n":-0,"array":[null,true,false,1.25,5e-324]}');
  const source = bytes(canonicalJson(value));
  for (const size of [1, 2, 3, 4, 7, 64, 65536]) {
    const actual = decode(source, size);
    assert.deepEqual(actual, parseJson(source.toString("utf8")));
    assert(actual && typeof actual === "object" && !Array.isArray(actual));
    assert.equal(Object.getPrototypeOf(actual), Object.prototype);
    assert.equal(Object.hasOwn(actual, "__proto__"), true);
    assert.equal(Object.is((actual as { n: number }).n, -0), false);
  }
  assert.deepEqual(decode(bytes('["\\ud83d\\ude00","\\ud800","\\udc00","\\u0061"]'), 1), ["😀", "\ud800", "\udc00", "a"]);
});

test("canonical JSON stream rejects invalid UTF-8, duplicate decoded keys and incomplete syntax", () => {
  const invalid = ['{"x":1,"\\u0078":2}', '[1,]', '{"x":1,}', '{"x" 1}', '"\\u12xz"', '"unterminated', '[true false]', 'true false', '"a\u0000b"'];
  for (const source of invalid) assert.throws(() => decode(bytes(source)), /JSON|Duplicate/);
  assert.throws(() => decode(Uint8Array.from([0x22, 0xc3, 0x28, 0x22])), /UTF-8/);
  assert.throws(() => decode(Uint8Array.from([0x22, 0xf0, 0x9f])), /UTF-8/);
});

test("canonical numbers keep binary64 values and reject noncanonical, unsafe and underflowing spellings", () => {
  for (const value of [0, 1, -1, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1.25, 5e-324, 1e-7, 1e-6]) {
    assert.equal(decode(bytes(JSON.stringify(value))), value);
  }
  for (const value of ["-0", "1.0", "01", "1e0", "1e+999999999999999999999999999999999999", "1e-999", "9007199254740992", "NaN", "1e+"])
    assert.throws(() => decode(bytes(value)), /JSON/);
});

test("stream depth is iterative and each decoded string uses UTF-16 code units", () => {
  const depth = 20_000, result = decode(bytes("[".repeat(depth) + "0" + "]".repeat(depth)), 127);
  let current: unknown = result;
  for (let i = 0; i < depth; i++) { assert(Array.isArray(current)); current = current[0]; }
  assert.equal(current, 0);
  assert.equal(decode(bytes('"😀x"'), 1, 3), "😀x");
  assert.throws(() => decode(bytes('"😀x"'), 1, 2), /string exceeds runtime capacity/);
  assert.throws(() => decode(bytes('"\\ud83d\\ude00x"'), 1, 2), /string exceeds runtime capacity/);
  assert.throws(() => decode(bytes('{"abc":0}'), 1, 2), /string exceeds runtime capacity/);
  const bounded = new InternalCanonicalJsonDecoder();
  assert.throws(() => bounded.write(Buffer.alloc(1_048_577)), /bounded input size/);
});

test("many individually representable values decode across bounded chunks without a whole-document string", () => {
  const part = "界😀\\\n".repeat(128);
  const values = Array.from({ length: 1000 }, (_, index) => ({ index, part, even: index % 2 === 0 }));
  const source = bytes(canonicalJson(values));
  const result = decode(source, 65_537);
  assert.deepEqual(result, values);
});
