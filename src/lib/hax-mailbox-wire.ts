// Shared wire-level contract for HAX-MAILBOX/1 (browser, server, and SDK interop).
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, randomBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { b64, fingerprint, temporalError, unb64, verifyEnvelope, type Envelope, type Identity } from "./hax-crypto.js";

export const MAILBOX_DOMAIN = "HAX-MAILBOX/1";
export const PROOF_SKEW_MS = 90_000;
export const MAX_REQUEST_BYTES = 32 * 1024;
export const MAX_CIPHERTEXT_BYTES = 16 * 1024;
export const MAX_PULL_LIMIT = 50;
export const MAX_PENDING_PER_RECIPIENT = 200;

export type MailboxOp = "put" | "pull" | "ack";
export type MailboxProof = {
  agent: string;
  publicKey: string;
  nonce: string;
  ts: number;
  signature: string;
};
export type MailboxRequest =
  | { op: "put"; envelope: Envelope }
  | { op: "pull"; proof: MailboxProof }
  | { op: "ack"; proof: MailboxProof; from: string; id: string };

const HEX20 = /^[0-9a-f]{20}$/;
const HEX32 = /^[0-9a-f]{32}$/;
const STD_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const ENV_KEYS = new Set(["v", "id", "from", "fromSig", "to", "ts", "exp", "kem", "nonce", "ct", "sig"]);
const PROOF_KEYS = new Set(["agent", "publicKey", "nonce", "ts", "signature"]);

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function hasExactKeys(o: Record<string, unknown>, allowed: Set<string>): boolean {
  const keys = Object.keys(o);
  if (keys.length !== allowed.size) return false;
  return keys.every((k) => allowed.has(k));
}

export function strictUnb64(s: unknown, exactLen?: number, maxLen?: number): Uint8Array {
  if (typeof s !== "string" || s.length === 0 || s.length % 4 !== 0 || !STD_B64.test(s)) {
    throw new Error("Invalid base64 encoding.");
  }
  const out = unb64(s);
  if (b64(out) !== s) throw new Error("Noncanonical base64 encoding.");
  if (exactLen !== undefined && out.length !== exactLen) {
    throw new Error(`Expected ${exactLen} bytes, got ${out.length}.`);
  }
  if (maxLen !== undefined && out.length > maxLen) {
    throw new Error(`Payload exceeds ${maxLen} bytes.`);
  }
  return out;
}

export function proofMessageBytes(
  audience: string,
  op: "pull" | "ack",
  agent: string,
  nonce: string,
  ts: number,
  from = "",
  id = "",
): Uint8Array {
  return utf8ToBytes(
    JSON.stringify([
      MAILBOX_DOMAIN,
      audience,
      op,
      agent,
      nonce,
      ts,
      op === "ack" ? from : "",
      op === "ack" ? id : "",
    ]),
  );
}

export function signMailboxProof(
  identity: Identity,
  op: "pull" | "ack",
  audience: string,
  target?: { from: string; id: string },
  now = Date.now(),
): MailboxProof {
  const nonce = bytesToHex(randomBytes(16));
  const ts = Math.trunc(now);
  const msg = proofMessageBytes(
    audience.toLowerCase(),
    op,
    identity.id,
    nonce,
    ts,
    op === "ack" ? (target?.from ?? "") : "",
    op === "ack" ? (target?.id ?? "") : "",
  );
  const sig = ed25519.sign(msg, unb64(identity.sigSk));
  return { agent: identity.id, publicKey: identity.sig, nonce, ts, signature: b64(sig) };
}

/** Strictly validates a HAX/1 envelope: whitelisted keys, exact binary lengths, time bounds, and Ed25519 signature. */
export function validateStrictEnvelope(raw: unknown, now = Date.now()): Envelope {
  if (!isPlainObject(raw)) throw new Error("Envelope must be a JSON object.");
  if (!hasExactKeys(raw, ENV_KEYS)) throw new Error("Envelope has missing or unknown fields.");

  const { v, id, from, fromSig, to, ts, exp, kem, nonce, ct, sig } = raw;
  if (v !== 1) throw new Error("Envelope version must be 1.");
  if (typeof id !== "string" || !HEX32.test(id)) throw new Error("Envelope id must be 32 lowercase hex chars.");
  if (typeof from !== "string" || !HEX20.test(from)) throw new Error("Envelope from must be 20 lowercase hex chars.");
  if (typeof to !== "string" || !HEX20.test(to)) throw new Error("Envelope to must be 20 lowercase hex chars.");
  if (typeof ts !== "number" || !Number.isSafeInteger(ts) || ts <= 0) throw new Error("Envelope ts must be a positive integer.");
  if (typeof exp !== "number" || !Number.isSafeInteger(exp) || exp <= 0) throw new Error("Envelope exp must be a positive integer.");

  strictUnb64(fromSig, 32);
  strictUnb64(kem, 1088);
  strictUnb64(nonce, 24);
  const ctBytes = strictUnb64(ct, undefined, MAX_CIPHERTEXT_BYTES);
  if (ctBytes.length < 16) throw new Error("Envelope ciphertext is too short.");
  strictUnb64(sig, 64);

  const env: Envelope = {
    v: 1,
    id,
    from,
    fromSig: fromSig as string,
    to,
    ts,
    exp,
    kem: kem as string,
    nonce: nonce as string,
    ct: ct as string,
    sig: sig as string,
  };
  const tErr = temporalError(env, now);
  if (tErr) throw new Error(`Envelope rejected: ${tErr}.`);
  if (!verifyEnvelope(env)) throw new Error("Envelope sender signature is invalid.");
  return env;
}

/** Strictly validates a mailbox pull/ack proof against the server's trusted audience origin. */
export function validateMailboxProof(
  raw: unknown,
  op: "pull" | "ack",
  audience: string,
  target?: { from: string; id: string },
  now = Date.now(),
): MailboxProof {
  if (!isPlainObject(raw)) throw new Error("Proof must be a JSON object.");
  if (!hasExactKeys(raw, PROOF_KEYS)) throw new Error("Proof has missing or unknown fields.");

  const { agent, publicKey, nonce, ts, signature } = raw;
  if (typeof agent !== "string" || !HEX20.test(agent)) throw new Error("Proof agent must be a 20-char hex fingerprint.");
  if (typeof nonce !== "string" || !HEX32.test(nonce)) throw new Error("Proof nonce must be 32 lowercase hex chars.");
  if (typeof ts !== "number" || !Number.isSafeInteger(ts)) throw new Error("Proof ts must be an integer Unix ms timestamp.");
  if (Math.abs(now - ts) > PROOF_SKEW_MS) throw new Error("Proof timestamp outside allowed +/-90s window.");

  const pkBytes = strictUnb64(publicKey, 32);
  const sigBytes = strictUnb64(signature, 64);
  if (fingerprint(pkBytes) !== agent) throw new Error("Proof agent does not match publicKey fingerprint.");

  const msg = proofMessageBytes(
    audience.toLowerCase(),
    op,
    agent,
    nonce,
    ts,
    op === "ack" ? (target?.from ?? "") : "",
    op === "ack" ? (target?.id ?? "") : "",
  );
  if (!ed25519.verify(sigBytes, msg, pkBytes)) throw new Error("Proof signature verification failed.");

  return { agent, publicKey: publicKey as string, nonce, ts, signature: signature as string };
}

/** Validates top-level POST /api/mailbox request shape and rejects unknown fields. */
export function parseMailboxRequestShape(raw: unknown):
  | { op: "put"; envelope: unknown }
  | { op: "pull"; proof: unknown }
  | { op: "ack"; proof: unknown; from: string; id: string } {
  if (!isPlainObject(raw)) throw new Error("Request body must be a JSON object.");
  const op = raw["op"];
  if (op === "put") {
    if (!hasExactKeys(raw, new Set(["op", "envelope"]))) throw new Error("put request accepts only op and envelope.");
    return { op: "put", envelope: raw["envelope"] };
  }
  if (op === "pull") {
    if (!hasExactKeys(raw, new Set(["op", "proof"]))) throw new Error("pull request accepts only op and proof.");
    return { op: "pull", proof: raw["proof"] };
  }
  if (op === "ack") {
    if (!hasExactKeys(raw, new Set(["op", "proof", "from", "id"]))) throw new Error("ack request accepts only op, proof, from, and id.");
    const from = raw["from"];
    const id = raw["id"];
    if (typeof from !== "string" || !HEX20.test(from)) throw new Error("ack from must be 20 lowercase hex chars.");
    if (typeof id !== "string" || !HEX32.test(id)) throw new Error("ack id must be 32 lowercase hex chars.");
    return { op: "ack", proof: raw["proof"], from, id };
  }
  throw new Error("Unsupported op; expected put, pull, or ack.");
}
