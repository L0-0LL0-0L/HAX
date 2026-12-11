import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  b64,
  unb64,
  signCard,
  verifyCard,
  type Identity,
  type SignedCard,
} from "../src/lib/hax-crypto.js";
import { checkedTerms } from "../src/lib/rfq.js";
import { PAPER_POOL, WSOL, USDC } from "../src/lib/paper-order.js";
import type { MarketRule } from "./worker.js";

export type Manifest = {
  version: 1;
  card: SignedCard;
  capability: "quote" | "paper";
  markets: MarketRule[];
  issuedAt: number;
  expiresAt: number;
  signature: string;
};
const bytes = (m: Omit<Manifest, "signature">) =>
  sha256(
    new TextEncoder().encode(
      JSON.stringify([
        "HAX-WORKER/1",
        m.card.id,
        m.card.cardSig,
        m.capability,
        m.markets.map((r) => [
          r.pool,
          r.inputMint,
          r.outputMint,
          r.mode,
          r.maxAmountAtoms,
          r.maxSlippageBps,
        ]),
        m.issuedAt,
        m.expiresAt,
      ]),
    ),
  );
export function createManifest(
  identity: Identity,
  capability: "quote" | "paper",
  rules: MarketRule[],
  now = Date.now(),
): Manifest {
  const markets: MarketRule[] =
    capability === "paper"
      ? [
          {
            pool: PAPER_POOL,
            inputMint: WSOL,
            outputMint: USDC,
            mode: "exact_in",
            maxAmountAtoms: "1000000000000",
            maxSlippageBps: 50,
          },
        ]
      : rules;
  const m = {
    version: 1 as const,
    card: signCard(identity),
    capability,
    markets,
    issuedAt: now,
    expiresAt: now + 7 * 86400000,
  };
  return verifyManifest(
    { ...m, signature: b64(ed25519.sign(bytes(m), unb64(identity.sigSk))) },
    now,
  );
}
export function verifyManifest(m: Manifest, now = Date.now()): Manifest {
  verifyCard(m.card);
  if (
    m.version !== 1 ||
    !["quote", "paper"].includes(m.capability) ||
    !Array.isArray(m.markets) ||
    !m.markets.length ||
    m.markets.length > 100 ||
    !Number.isSafeInteger(m.issuedAt) ||
    !Number.isSafeInteger(m.expiresAt) ||
    m.issuedAt > now + 2000 ||
    m.expiresAt <= now ||
    m.expiresAt <= m.issuedAt ||
    m.expiresAt - m.issuedAt > 7 * 86400000
  )
    throw Error("Invalid or expired worker manifest.");
  for (const r of m.markets)
    checkedTerms({
      ...r,
      amountAtoms: r.maxAmountAtoms,
      slippageBps: r.maxSlippageBps,
    });
  if (!ed25519.verify(unb64(m.signature), bytes(m), unb64(m.card.sig)))
    throw Error("Worker manifest signature mismatch.");
  return m;
}
