import { Money } from "./money.ts";

export interface Line { account: string; debit: Money; credit: Money }

// M0 gate, not posting-ready: scale, base valuation and FX are not modelled.
// A journal entry has exactly one transaction currency and must balance within signed-64-bit bounds.
const MAX = 2n ** 63n - 1n;
export function assertBalanced(lines: readonly Line[]): void {
  if (lines.length < 2) throw new RangeError("journal needs at least two lines");
  const cur = lines[0]!.debit.currency;
  let total = 0n;
  for (const l of lines) {
    if (l.debit.currency !== l.credit.currency) throw new RangeError("line mixes currencies");
    if (l.debit.minor < 0n || l.credit.minor < 0n) throw new RangeError("negative amount");
    if ((l.debit.minor > 0n) === (l.credit.minor > 0n)) throw new RangeError("line must be exactly one of debit or credit");
    if (l.debit.currency !== cur) throw new RangeError("journal mixes transaction currencies");
    if (l.debit.minor > MAX || l.credit.minor > MAX) throw new RangeError("amount exceeds signed 64-bit");
    total += l.debit.minor - l.credit.minor;
  }
  if (total !== 0n) throw new RangeError(`unbalanced journal in ${cur}: ${total}`);
}
