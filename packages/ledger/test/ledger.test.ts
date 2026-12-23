import test from "node:test";
import assert from "node:assert/strict";
import { Money, assertBalanced } from "../src/index.ts";

const m = (n: bigint, c = "SGD") => new Money(n, c);
test("rejects non-bigint and bad currency", () => {
  assert.throws(() => new Money(1 as unknown as bigint, "SGD"), TypeError);
  assert.throws(() => new Money(1n, "sgd"), RangeError);
});
test("mixed currency arithmetic throws", () => {
  assert.throws(() => m(1n).add(m(1n, "EUR")), RangeError);
  assert.equal(m(5n).sub(m(2n)).minor, 3n);
});
test("balanced journal passes, unbalanced fails", () => {
  assertBalanced([{ account: "exp", debit: m(100n), credit: m(0n) }, { account: "bank", debit: m(0n), credit: m(100n) }]);
  assert.throws(() => assertBalanced([{ account: "exp", debit: m(100n), credit: m(0n) }, { account: "bank", debit: m(0n), credit: m(99n) }]), /unbalanced/);
});
test("cross-currency lines must balance per currency", () => {
  assert.throws(() => assertBalanced([{ account: "a", debit: m(100n), credit: m(0n) }, { account: "b", debit: m(0n, "EUR"), credit: m(100n, "EUR") }]), /unbalanced/);
});
