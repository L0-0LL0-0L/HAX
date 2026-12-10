import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { storage } from "./mailbox-storage.server";
import { MAX_PENDING_PER_RECIPIENT, MAX_PULL_LIMIT, MAX_REQUEST_BYTES, PROOF_SKEW_MS,
  parseMailboxRequestShape, validateMailboxProof, validateStrictEnvelope } from "./hax-mailbox-wire";

class Fault extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const json = (value: object, status = 200) => Response.json(value, {
  status, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
});

async function readBody(request: Request): Promise<unknown> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new Fault(415, "Send application/json.");
  }
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) throw new Fault(413, "Request is too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new Fault(400, "Missing request body.");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_REQUEST_BYTES) { await reader.cancel(); throw new Fault(413, "Request is too large."); }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Fault(400, "Invalid JSON."); }
}

function validate<T>(fn: () => T, status: number): T {
  try { return fn(); }
  catch (error) { throw new Fault(status, error instanceof Error ? error.message : "Invalid request."); }
}

async function limit(key: string, max: number, now: number) {
  const start = Math.floor(now / 60_000) * 60_000;
  if (await storage("check_rate", key, start, start + 120_000, max) !== true) throw new Fault(429, "Mailbox rate limit reached. Retry in a minute.");
}

let nextPrune = 0;
export async function handleMailbox(request: Request, peerIP?: string): Promise<Response> {
  try {
    if (request.method === "GET") {
      if (await storage("health") !== true) throw new Error("Storage unavailable.");
      return json({ ready: true, protocol: "HAX-MAILBOX/1" });
    }
    if (request.method !== "POST") throw new Fault(405, "Use GET or POST.");
    const url = new URL(request.url);
    const origins = (process.env["HAX_MAILBOX_ORIGINS"] ?? "https://hax-agent.vip").split(",").map(s => s.trim());
    if (!origins.includes(url.origin)) throw new Fault(403, "Unconfigured mailbox origin.");
    const now = Date.now();
    if (now >= nextPrune) {
      nextPrune = now + 30_000;
      try { await storage("prune", now, 500); } catch (error) { nextPrune = 0; throw error; }
    }
    // If the runtime cannot identify a peer, all such requests share one bounded bucket.
    const ipHash = bytesToHex(sha256(utf8ToBytes(peerIP || "unknown")));
    await limit("ip/" + ipHash, 180, now);
    const raw = await readBody(request);
    const op = validate(() => parseMailboxRequestShape(raw), 400);
    if (op.op === "put") {
      const env = validate(() => validateStrictEnvelope(op.envelope), 400);
      await limit("agent/" + env.from, 90, now);
      const result = await storage("put", env.from, env.id, env.to, env, env.ts, env.exp, Date.now(), MAX_PENDING_PER_RECIPIENT);
      if (result === "queue_full") throw new Fault(429, "The recipient's mailbox is full.");
      if (result === "expired") throw new Fault(410, "Envelope expired.");
      if (result === "conflict") throw new Fault(409, "Message ID already used for another envelope.");
      if (result !== "accepted" && result !== "duplicate") throw new Error("Invalid database response.");
      return json({ result, id: env.id });
    }
    const target = op.op === "ack" ? { from: op.from, id: op.id } : undefined;
    const proof = validate(() => validateMailboxProof(op.proof, op.op, url.origin, target), 401);
    await limit("agent/" + proof.agent, 90, now);
    if (await storage("consume_nonce", proof.agent, proof.nonce, proof.ts + PROOF_SKEW_MS + 1) !== true) {
      throw new Fault(409, "Mailbox proof was already used.");
    }
    if (op.op === "pull") return json({ envelopes: await storage("pull", proof.agent, Date.now(), MAX_PULL_LIMIT) });
    if (await storage("ack", proof.agent, op.from, op.id) !== true) throw new Error("Invalid acknowledgement.");
    return json({ result: "acknowledged" });
  } catch (error) {
    if (error instanceof Fault) return json({ error: error.message }, error.status);
    return json({ ready: false, error: "Mailbox storage is unavailable." }, 503);
  }
}
