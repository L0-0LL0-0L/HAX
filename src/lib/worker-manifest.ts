// HAX-WORKER/1: byte-compatible with the public SDK manifest specification.
import { ed25519 } from "@noble/curves/ed25519.js";
import { manifestDigest, verifyWorkerManifest } from "./worker-manifest-core";
import { b64, unb64, signCard, verifyCard, type Identity, type SignedCard } from "./hax-crypto";
import { validateRfqTerms, type RfqTerms } from "./rfq-browser";
export type MarketRule = Pick<RfqTerms, "pool" | "inputMint" | "outputMint" | "mode"> & { maxAmountAtoms: string; maxSlippageBps: number };
export type Manifest = { version: 1; card: SignedCard; capability: "quote" | "paper"; markets: MarketRule[]; issuedAt: number; expiresAt: number; signature: string };
export function verifyManifest(raw: unknown, now = Date.now()): Manifest {
  return verifyWorkerManifest(raw, verifyCard, r => { if(!r || Object.keys(validateRfqTerms({...r,amountAtoms:r.maxAmountAtoms,slippageBps:r.maxSlippageBps})).length)throw Error("Invalid worker market limits."); }, now);
}
export function createManifest(identity: Identity, capability: Manifest["capability"], markets: MarketRule[], now = Date.now()): Manifest {
  const m = { version: 1 as const, card: signCard(identity), capability, markets, issuedAt: now, expiresAt: now + 7 * 86400000 };
  return verifyManifest({ ...m, signature: b64(ed25519.sign(manifestDigest(m), unb64(identity.sigSk))) }, now);
}
export function compatibleWorker(raw: unknown, terms: RfqTerms, now = Date.now()): Manifest | null {
  try {
    const m = verifyManifest(raw, now);
    if (Object.keys(validateRfqTerms(terms)).length || m.capability !== "quote") return null;
    return m.markets.some(r => r.pool === terms.pool && r.inputMint === terms.inputMint && r.outputMint === terms.outputMint && r.mode === terms.mode && BigInt(terms.amountAtoms) <= BigInt(r.maxAmountAtoms) && terms.slippageBps <= r.maxSlippageBps) ? m : null;
  } catch { return null; }
}
