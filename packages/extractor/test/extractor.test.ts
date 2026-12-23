import test from "node:test";
import assert from "node:assert/strict";
import { MockRunner } from "../src/index.ts";

test("mock runner returns canned evidence and rejects unknown files", async () => {
  const r = new MockRunner({ "a.pdf": { file: "a.pdf", evidence: {}, confidence: 0.9 } });
  assert.equal((await r.extract({ batchDir: "/x", files: ["a.pdf"] }))[0]!.confidence, 0.9);
  await assert.rejects(r.extract({ batchDir: "/x", files: ["b.pdf"] }));
});

test("mock runner rejects uncanned names that match built-in properties", async () => {
  const r = new MockRunner({});
  for (const f of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    await assert.rejects(r.extract({ batchDir: "/x", files: [f] }), /no canned result/, f);
  }
});
