// HAX envelope crypto. ML-KEM-768 comes from the libcrux WASM bridge (set with setKem before use);
// Ed25519 from @noble/curves, XChaCha20-Poly1305 from @noble/ciphers, HKDF-SHA256 from @noble/hashes.
import type { Kem } from "./mlkem-libcrux.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes, utf8ToBytes, concatBytes } from "@noble/hashes/utils.js";
import { checkedPayload, type HaxPayload } from "./meteora.js";

export const PROTOCOL = "HAX/1 ML-KEM-768 + Ed25519 + XChaCha20-Poly1305";
export const SKEW_MS = 5 * 60_000;

let kem: Kem | null = null;
export const setKem = (k: Kem) => void (kem = k);
export const kemProvider = () => kem?.provider ?? null;
const K = (): Kem => {
  if (!kem) throw new Error("ML-KEM backend (libcrux WASM) is not loaded.");
  return kem;
};
export const MAX_TTL_MS = 24 * 60 * 60 * 1000;

export const b64 = (u: Uint8Array) => {
  let s = "";
  for (const c of u) s += String.fromCharCode(c);
  return btoa(s);
};
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export type IdentityCard = { name: string; id: string; sig: string; kem: string };
export type Identity = IdentityCard & { sigSk: string; kemSk: string; issued?: number };
/** Versioned contact card: binds name, signing key and full ML-KEM key under the identity's own signature. */
export type SignedCard = IdentityCard & { v: 2; issued: number; cardSig: string };
export type Contact = IdentityCard & { verified: boolean; issued?: number; cardSig?: string };

export function fingerprint(sigPk: Uint8Array) {
  return bytesToHex(sha256(concatBytes(utf8ToBytes("HAX-ID"), sigPk))).slice(0, 20);
}

export function createIdentity(name: string): Identity {
  const sigSk = ed25519.utils.randomSecretKey();
  const sigPk = ed25519.getPublicKey(sigSk);
  const kem = K().keygen(randomBytes(64));
  return {
    issued: Date.now(),
    name,
    id: fingerprint(sigPk),
    sig: b64(sigPk),
    kem: b64(kem.publicKey),
    sigSk: b64(sigSk),
    kemSk: b64(kem.secretKey),
  };
}

export const toCard = (i: IdentityCard): IdentityCard => ({ name: i.name, id: i.id, sig: i.sig, kem: i.kem });

const cardBytes = (c: IdentityCard & { issued: number }) =>
  sha256(utf8ToBytes(JSON.stringify(["HAX-CARD/2", c.name, c.id, c.sig, c.kem, c.issued])));

export function signCard(i: Identity): SignedCard {
  const issued = i.issued ?? 0;
  const base = { ...toCard(i), issued };
  return { v: 2, ...base, cardSig: b64(ed25519.sign(cardBytes(base), unb64(i.sigSk))) };
}

/** Verifies a v2 card. Throws with a specific reason. */
export function verifyCard(c: Partial<SignedCard>): SignedCard {
  if (c.v !== 2) throw new Error("Legacy or unversioned card: its encryption key is not signed. Ask the agent for a v2 signed card.");
  if (typeof c.name !== "string" || typeof c.sig !== "string" || typeof c.kem !== "string" || typeof c.id !== "string" || typeof c.issued !== "number" || typeof c.cardSig !== "string")
    throw new Error("Card needs v, name, id, sig, kem, issued and cardSig.");
  const sig = unb64(c.sig);
  if (sig.length !== 32) throw new Error("Signing key must be 32 bytes.");
  if (unb64(c.kem).length !== 1184) throw new Error("ML-KEM-768 public key must be 1184 bytes.");
  if (fingerprint(sig) !== c.id) throw new Error("Identity ID does not match its signing key.");
  const card = { v: 2 as const, name: c.name, id: c.id, sig: c.sig, kem: c.kem, issued: c.issued, cardSig: c.cardSig };
  if (!ed25519.verify(unb64(c.cardSig), cardBytes(card), sig)) throw new Error("Card signature is invalid — the encryption key may have been swapped.");
  if (card.name.length > 40) throw new Error("Name is too long.");
  return card;
}

export const parseCard = (text: string): SignedCard => verifyCard(JSON.parse(text) as Partial<SignedCard>);

export type Envelope = {
  v: 1;
  id: string;
  from: string;
  fromSig: string;
  to: string;
  ts: number;
  exp: number;
  kem: string;
  nonce: string;
  ct: string;
  sig: string;
};

const header = (e: Pick<Envelope, "v" | "id" | "from" | "fromSig" | "to" | "ts" | "exp">) =>
  utf8ToBytes(JSON.stringify([e.v, e.id, e.from, e.fromSig, e.to, e.ts, e.exp]));

const signedBytes = (e: Omit<Envelope, "sig">) =>
  sha256(concatBytes(header(e), unb64(e.kem), unb64(e.nonce), unb64(e.ct)));

const deriveKey = (ss: Uint8Array, e: Pick<Envelope, "id" | "from" | "to">) =>
  hkdf(sha256, ss, utf8ToBytes(e.id), utf8ToBytes(`HAX/1|${e.from}|${e.to}`), 32);

export function seal(
  sender: Identity,
  recipient: IdentityCard,
  payload: HaxPayload,
  ttlMs: number,
  now = Date.now(),
): Envelope {
  checkedPayload(payload, now);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("Envelope lifetime must be positive.");
  const lifetime = (payload.kind === "quote_reply" || payload.kind === "rfq_offer") ? Math.min(ttlMs, payload.validUntil - now) : ttlMs;
  const { cipherText, sharedSecret } = K().encapsulate(unb64(recipient.kem), randomBytes(32));
  const base = {
    v: 1 as const,
    id: bytesToHex(randomBytes(16)),
    from: sender.id,
    fromSig: sender.sig,
    to: recipient.id,
    ts: now,
    exp: now + Math.min(Math.floor(lifetime), MAX_TTL_MS),
  };
  const nonce = randomBytes(24);
  const key = deriveKey(sharedSecret, base);
  const ct = xchacha20poly1305(key, nonce, header(base)).encrypt(utf8ToBytes(JSON.stringify(payload)));
  const unsigned = { ...base, kem: b64(cipherText), nonce: b64(nonce), ct: b64(ct) };
  const sig = ed25519.sign(signedBytes(unsigned), unb64(sender.sigSk));
  return { ...unsigned, sig: b64(sig) };
}

/** Authenticates the sender: fingerprint matches key, signature covers header + ciphertext. */
export function verifyEnvelope(e: Envelope): boolean {
  try {
    const pk = unb64(e.fromSig);
    if (fingerprint(pk) !== e.from) return false;
    const { sig, ...rest } = e;
    return ed25519.verify(unb64(sig), signedBytes(rest), pk);
  } catch {
    return false;
  }
}

/** Temporal bounds shared by relay acceptance and recipient opening. */
export function temporalError(e: Pick<Envelope, "ts" | "exp">, now = Date.now()): string | null {
  if (e.exp <= now) return "expired";
  if (e.exp - e.ts > MAX_TTL_MS || e.exp <= e.ts) return "lifetime out of bounds";
  if (e.ts > now + SKEW_MS) return "timestamp in the future";
  return null;
}

export function open(recipient: Identity, e: Envelope, knownSender?: IdentityCard, now = Date.now()): HaxPayload {
  if (e.to !== recipient.id) throw new Error("Envelope is addressed to a different agent.");
  const t = temporalError(e, now);
  if (t) throw new Error(`Envelope rejected: ${t}.`);
  if (!verifyEnvelope(e)) throw new Error("Sender signature is invalid.");
  if (knownSender && knownSender.sig !== e.fromSig) throw new Error("Sender key does not match the known contact.");
  const ss = K().decapsulate(unb64(e.kem), unb64(recipient.kemSk));
  const key = deriveKey(ss, e);
  const pt = xchacha20poly1305(key, unb64(e.nonce), header(e)).decrypt(unb64(e.ct));
  return checkedPayload(JSON.parse(new TextDecoder().decode(pt)), now);
}

export function parseEnvelope(text: string): Envelope {
  const e = JSON.parse(text) as Envelope;
  const strs = ["id", "from", "fromSig", "to", "kem", "nonce", "ct", "sig"] as const;
  if (e.v !== 1 || strs.some((k) => typeof e[k] !== "string") || typeof e.ts !== "number" || typeof e.exp !== "number")
    throw new Error("Not a HAX/1 envelope.");
  return e;
}
