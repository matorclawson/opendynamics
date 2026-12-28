/** Who is asking, and how often they may ask to sign in, when the books are served to the internet. */
import { isIPv6 } from "node:net";
import type { IncomingMessage } from "node:http";

const PER_MINUTE = 20, REMEMBERED = 10_000;

/**
 * The address the proxy on this machine saw: the last one it wrote, as anything before it is the caller's own
 * claim. An IPv6 caller holds a whole /64, so that is what is counted.
 */
export function caller(req: IncomingMessage): string {
  const address = String(req.headers["x-forwarded-for"] ?? "").split(",").at(-1)!.trim() || req.socket.remoteAddress || "";
  if (!isIPv6(address) || address.includes(".")) return address;
  const [head = "", tail] = address.split("::");
  const left = head ? head.split(":") : [], right = tail ? tail.split(":") : [];
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  return groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16)).join(":");
}

/** True while `who` has asked no more than PER_MINUTE times in the current minute. */
export function limiter(now: () => number = Date.now): (who: string) => boolean {
  const seen = new Map<string, { count: number; until: number }>();
  return (who) => {
    let entry = seen.get(who);
    if (!entry || entry.until <= now()) {
      seen.delete(who);
      // Bounded: the longest remembered is forgotten first.
      if (seen.size >= REMEMBERED) seen.delete(seen.keys().next().value!);
      seen.set(who, entry = { count: 0, until: now() + 60_000 });
    }
    return ++entry.count <= PER_MINUTE;
  };
}
