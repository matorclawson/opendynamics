// Deterministic suggestions only; nothing is categorized until the owner confirms.
const RULES: [RegExp, string][] = [
  [/\b(hetzner|anthropic|openai|github|google cloud|aws|vercel|cloudflare)\b/i, "software"],
  [/\b(ryanair|british airways|expedia|uber|hotel|booking\.com|airbnb)\b/i, "travel"],
  [/\b(osome|accounting|legal|notary)\b/i, "professional"],
];
export function suggestCategory(description: string): string | null {
  const hits = new Set(RULES.filter(([r]) => r.test(description)).map(([, a]) => a));
  return hits.size === 1 ? [...hits][0]! : null;
}
