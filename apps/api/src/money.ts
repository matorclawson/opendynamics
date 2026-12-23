// Decimal-string <-> minor units. No floats. Only currencies whose exponent is known to be 2.
export const CURRENCIES = ["SGD", "EUR", "GBP", "USD", "MXN"] as const;
const MAX = 2n ** 63n - 1n;

export function parseAmount(text: string, currency: string): bigint {
  if (!(CURRENCIES as readonly string[]).includes(currency)) throw new RangeError("unsupported currency");
  const m = /^(\d{1,17})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) throw new RangeError("amount must be a plain decimal with at most 2 places");
  const minor = BigInt(m[1]!) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
  if (minor <= 0n || minor > MAX) throw new RangeError("amount out of range");
  return minor;
}

export function formatAmount(minor: bigint): string {
  const sign = minor < 0n ? "-" : "";
  const abs = minor < 0n ? -minor : minor;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, "0")}`;
}

/** Business keys for duplicate detection: compatibility-normalized, case-folded, whitespace collapsed. */
export function businessKey(text: string): string {
  return text.normalize("NFKC").replace(/\s+/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/ +/g, " ").trim().toUpperCase().toLowerCase();
}
