import { Money } from "./money.ts";

export interface Line { account: string; debit: Money; credit: Money }

// A journal entry must be single-currency per line pair and balanced per currency.
export function assertBalanced(lines: readonly Line[]): void {
  if (lines.length < 2) throw new RangeError("journal needs at least two lines");
  const totals = new Map<string, bigint>();
  for (const l of lines) {
    if (l.debit.currency !== l.credit.currency) throw new RangeError("line mixes currencies");
    if (l.debit.minor < 0n || l.credit.minor < 0n) throw new RangeError("negative amount");
    if ((l.debit.minor > 0n) === (l.credit.minor > 0n)) throw new RangeError("line must be exactly one of debit or credit");
    totals.set(l.debit.currency, (totals.get(l.debit.currency) ?? 0n) + l.debit.minor - l.credit.minor);
  }
  for (const [cur, t] of totals) if (t !== 0n) throw new RangeError(`unbalanced journal in ${cur}: ${t}`);
}
