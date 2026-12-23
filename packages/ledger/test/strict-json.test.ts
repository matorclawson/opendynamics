import test from "node:test";
import assert from "node:assert/strict";
import { parseStrictJson } from "../src/index.ts";

test("parses ordinary JSON", () => {
  assert.equal(JSON.stringify(parseStrictJson('{"a":[1,{"b":null}],"c":"x"}')), '{"a":[1,{"b":null}],"c":"x"}');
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
