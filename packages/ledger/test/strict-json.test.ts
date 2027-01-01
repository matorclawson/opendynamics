import test from "node:test";
import assert from "node:assert/strict";
import { parseStrictJson } from "../src/index.ts";

test("parses ordinary JSON", () => {
  assert.equal(JSON.stringify(parseStrictJson('{"a":[true,{"b":null}],"c":"x"}')), '{"a":[true,{"b":null}],"c":"x"}');
});
test("rejects duplicate top-level, nested and escaped keys", () => {
  assert.throws(() => parseStrictJson('{"total":1,"total":2}'), /duplicate/);
  assert.throws(() => parseStrictJson('{"r":{"x":1,"x":2}}'), /duplicate/);
  assert.throws(() => parseStrictJson('{"total":1,"tot\\u0061l":2}'), /duplicate/);
  assert.throws(() => parseStrictJson('[{"k":1,"k":1}]'), /duplicate/);
});
test("same key in sibling objects is fine; malformed input rejected", () => {
  parseStrictJson('[{"k":1},{"k":2}]');
  assert.throws(() => parseStrictJson('{"a":1,}'));
  assert.throws(() => parseStrictJson('{"a":1} x'));
  assert.throws(() => parseStrictJson(1 as unknown as string), TypeError);
});
test("integers are lossless bigint; fractions and exponents rejected", () => {
  assert.equal(parseStrictJson("9007199254740993"), 9007199254740993n);
  assert.equal(parseStrictJson("9223372036854775807"), 9223372036854775807n);
  assert.equal(parseStrictJson("-5"), -5n);
  assert.throws(() => parseStrictJson("1e400"), RangeError);
  assert.throws(() => parseStrictJson("1.5"), RangeError);
  assert.throws(() => parseStrictJson("1E2"), RangeError);
});
test("size and depth limits", () => {
  assert.throws(() => parseStrictJson("[".repeat(65) + "]".repeat(65)), /deep/);
  parseStrictJson("[".repeat(64) + "]".repeat(64));
  assert.throws(() => parseStrictJson('"abcdef"', { maxBytes: 4 }), RangeError);
});
test("limits must be positive safe integers", () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, 2 ** 60]) {
    assert.throws(() => parseStrictJson("1", { maxBytes: bad }), RangeError);
    assert.throws(() => parseStrictJson("1", { maxDepth: bad }), RangeError);
  }
});

import {readFileSync} from "node:fs";
test("shared Rust and TypeScript intake vectors",()=>{
 const vectors=JSON.parse(readFileSync(new URL("strict-vectors.json",import.meta.url),"utf8"));
 for(const [input,valid] of vectors){
   const parse=()=>parseStrictJson(input,{maxDepth:4,maxBytes:65536});
   if(valid)assert.doesNotThrow(parse,input);else assert.throws(parse,undefined,input);
 }
});
