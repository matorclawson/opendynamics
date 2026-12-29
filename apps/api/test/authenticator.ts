import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export const sha256 = (v: string | Buffer) => createHash("sha256").update(v).digest();
export const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");

/** A software authenticator: the bytes a browser would hand over. `over` bends one of them. */
export function authenticator(type: "ec" | "rsa" = "ec") {
  const keys = type === "ec" ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
  const id = randomBytes(16);
  type Over = { origin?: string; type?: string; rp?: string; flags?: number; counter?: number; challenge?: string };
  const client = (kind: string, challenge: string, origin: string, o: Over) =>
    Buffer.from(JSON.stringify({ type: o.type ?? kind, challenge: o.challenge ?? challenge, origin: o.origin ?? origin }));
  const data = (flags: number, o: Over, tail = Buffer.alloc(0)) => {
    const head = Buffer.alloc(5);
    head[0] = o.flags ?? flags;
    head.writeUInt32BE(o.counter ?? 0, 1);
    return Buffer.concat([sha256(o.rp ?? "localhost"), head, tail]);
  };
  return {
    id: b64(id),
    create(challenge: string, origin: string, o: Over = {}) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      return { id: b64(id), publicKey: b64(keys.publicKey.export({ type: "spki", format: "der" })),
        clientDataJSON: b64(client("webauthn.create", challenge, origin, o)),
        authenticatorData: b64(data(0x45, o, Buffer.concat([Buffer.alloc(16), length, id]))) };
    },
    get(challenge: string, origin: string, o: Over = {}) {
      const clientData = client("webauthn.get", challenge, origin, o), authData = data(0x05, o);
      return { id: b64(id), clientDataJSON: b64(clientData), authenticatorData: b64(authData),
        signature: b64(sign("sha256", Buffer.concat([authData, sha256(clientData)]), keys.privateKey)) };
    },
  };
}
