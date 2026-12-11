import { ed25519 } from "@noble/curves/ed25519.js";
import { manifestDigest, verifyWorkerManifest } from "../src/lib/worker-manifest-core.js";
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
    { ...m, signature: b64(ed25519.sign(manifestDigest(m), unb64(identity.sigSk))) },
    now,
  );
}
export function verifyManifest(m: Manifest, now = Date.now()): Manifest {
  return verifyWorkerManifest(m, verifyCard, r => { checkedTerms({...r,amountAtoms:r.maxAmountAtoms,slippageBps:r.maxSlippageBps}); }, now);
}
