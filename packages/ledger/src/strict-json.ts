// Intake-boundary JSON parser that rejects duplicate object keys (nested and escaped forms
// are compared after unescaping). JSON.parse silently keeps the last value, SQLite JSON1 can
// keep the first, so review payloads must be unambiguous before they reach any store.
// Numbers: integer lexemes become bigint (lossless); fractional/exponent forms are rejected,
// since money is integer minor units. Limits apply before parsing begins.
export interface StrictJsonLimits { maxBytes?: number; maxDepth?: number }

export function parseStrictJson(text: string, limits: StrictJsonLimits = {}): unknown {
  if (typeof text !== "string") throw new TypeError("JSON text must be a string");
  const maxBytes = limits.maxBytes ?? 1_048_576;
  const maxDepth = limits.maxDepth ?? 64;
  for (const [n, v] of [["maxBytes", maxBytes], ["maxDepth", maxDepth]] as const)
    if (!Number.isSafeInteger(v) || v < 1) throw new RangeError(`${n} must be a positive safe integer`);
  if (new TextEncoder().encode(text).length > maxBytes) throw new RangeError("JSON input too large");
  let depth = 0;
  let i = 0;
  const err = (m: string): never => { throw new SyntaxError(`${m} at ${i}`); };
  const ws = (): void => { while (i < text.length && " \t\n\r".includes(text[i]!)) i++; };
  const str = (): string => {
    const start = i;
    i++; // opening quote
    while (i < text.length && text[i] !== '"') { if (text[i] === "\\") i++; i++; }
    if (i >= text.length) err("unterminated string");
    i++;
    const decoded=JSON.parse(text.slice(start,i)) as string;
    if(!decoded.isWellFormed())return err("unpaired surrogate");
    return decoded;
  };
  const value = (): unknown => {
    ws();
    const c = text[i];
    if (c === "{") {
      if (++depth > maxDepth) err("nesting too deep");
      i++;
      const keys = new Set<string>();
      const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      ws();
      if (text[i] === "}") { i++; depth--; return out; }
      for (;;) {
        ws();
        if (text[i] !== '"') err("expected key");
        const k = str();
        if (keys.has(k)) err(`duplicate key ${JSON.stringify(k)}`);
        keys.add(k);
        ws();
        if (text[i] !== ":") err("expected colon");
        i++;
        out[k] = value();
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; depth--; return out; }
        err("expected , or }");
      }
    }
    if (c === "[") {
      if (++depth > maxDepth) err("nesting too deep");
      i++;
      const out: unknown[] = [];
      ws();
      if (text[i] === "]") { i++; depth--; return out; }
      for (;;) {
        out.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; depth--; return out; }
        err("expected , or ]");
      }
    }
    if (c === '"') return str();
    const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (!m) return err("unexpected token");
    i += m[0].length;
    if (m[0] === "-0") return err("negative zero");
    if (/^-?\d+$/.test(m[0])) return BigInt(m[0]);
    if (/^-?[\d.eE+-]+$/.test(m[0])) throw new RangeError(`non-integer number ${m[0]} rejected at intake`);
    return JSON.parse(m[0]);
  };
  const v = value();
  ws();
  if (i !== text.length) err("trailing content");
  return v;
}
