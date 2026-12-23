import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseStrictJson } from "../../../packages/ledger/src/strict-json.ts";
import { Books, UserError, type ReviewInput } from "./books.ts";
import { localConfirm, type ApprovalGate } from "./approval.ts";

const WEB = fileURLToPath(new URL("../../web/public/", import.meta.url));
const STATIC: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
};

async function body(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > limit) throw new UserError("request body too large", 413);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function json(req: IncomingMessage, keys: readonly string[]): Promise<Record<string, unknown>> {
  if (!/^application\/json(\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) throw new UserError("content-type must be application/json", 415);
  let v: unknown;
  try { v = parseStrictJson(new TextDecoder("utf-8", { fatal: true }).decode(await body(req, 65536)), { maxBytes: 65536, maxDepth: 4 }); }
  catch (e) { if (e instanceof UserError) throw e; throw new UserError("invalid JSON"); }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new UserError("body must be an object");
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join() !== [...keys].sort().join()) throw new UserError(`expected fields: ${keys.join(", ")}`);
  return o;
}

function send(res: ServerResponse, status: number, type: string, data: string | Buffer): void {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(data),
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
  });
  res.end(data);
}

/** Local single-user server. No authentication: bind to loopback only. */
export function createApp(books: Books, gate: ApprovalGate = localConfirm): Server {
  return createServer(async (req, res) => {
    const reply = (status: number, v: unknown) => send(res, status, "application/json", JSON.stringify(v));
    try {
      // Refuse DNS-rebinding and cross-site requests.
      const port = req.socket.localPort;
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!hosts.includes(req.headers.host ?? "")) throw new UserError("unexpected host", 403);
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      if (req.method === "GET") {
        const file = STATIC[path];
        if (file) return send(res, 200, file[1], readFileSync(WEB + file[0]));
        if (path === "/api/accounts") return reply(200, books.accounts());
        if (path === "/api/documents") return reply(200, books.documents());
        if (path === "/api/trial-balance") return reply(200, books.trialBalance());
        const m = /^\/api\/documents\/([0-9a-f-]{36})\/content$/.exec(path);
        if (m) { const c = books.content(m[1]!); return send(res, 200, c.mediaType, c.bytes); }
      } else if (req.method === "POST") {
        const origin = req.headers.origin;
        if (req.headers["x-opendynamics"] !== "1" || (origin !== undefined && origin !== `http://${req.headers.host}`))
          throw new UserError("cross-site request refused", 403);
        if (path === "/api/documents") return reply(201, books.addDocument(await body(req, 8 * 1024 * 1024)));
        const m = /^\/api\/documents\/([0-9a-f-]{36})\/(review|post|reverse)$/.exec(path);
        if (m) {
          const id = m[1]!;
          if (m[2] === "review") {
            const keys = ["vendor", "number", "date", "currency", "amount", "expenseAccount"] as const;
            const o = await json(req, keys);
            if (!keys.every((k) => typeof o[k] === "string")) throw new UserError("all review fields must be strings");
            return reply(201, books.review(id, o as unknown as ReviewInput));
          }
          if (m[2] === "post") {
            const { reviewVersion } = await json(req, ["reviewVersion"]);
            if (typeof reviewVersion !== "bigint") throw new UserError("reviewVersion must be an integer");
            if (!(await gate.approve({ documentId: id, reviewVersion })).approved) throw new UserError("posting not approved", 403);
            return reply(201, books.post(id, reviewVersion));
          }
          const { date } = await json(req, ["date"]);
          if (typeof date !== "string") throw new UserError("date must be a string");
          return reply(201, books.reverse(id, date));
        }
      }
      throw new UserError("not found", 404);
    } catch (e) {
      if (e instanceof UserError) return reply(e.status, { error: e.message });
      const msg = e instanceof Error ? e.message : String(e);
      // Database refusals (constraints and triggers) are the caller's conflict, not a server fault.
      if ((e as { code?: string }).code === "ERR_SQLITE_ERROR") return reply(409, { error: msg });
      console.error(e);
      return reply(500, { error: "internal error" });
    }
  });
}
