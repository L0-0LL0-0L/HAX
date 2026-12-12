import { verifyCard } from "../src/lib/hax-crypto.js";
import { PublicKey } from "@solana/web3.js";
import {
  verifyServiceManifest,
  signService,
  serviceHash,
  SERVICE_POOL,
  SERVICE_USDC,
  type ServiceManifest,
} from "../src/lib/service-wire.js";
import type { HaxAgent } from "./node.js";
export * from "../src/lib/service-wire.js";
export function verifyProvider(raw: unknown, now = Date.now()) {
  const m = verifyServiceManifest(raw, verifyCard, now);
  if (!PublicKey.isOnCurve(new PublicKey(m.payout).toBytes()))
    throw Error("Provider payout must be a public wallet.");
  return m;
}
export function publishService(
  agent: HaxAgent,
  payout: string,
  feeAtoms: string,
  now = Date.now(),
): ServiceManifest {
  const m = signService(
    {
      kind: "hax_service_manifest_v1" as const,
      card: agent.card,
      service: "meteora_pretrade" as const,
      serviceVersion: 1 as const,
      network: "solana-mainnet" as const,
      mint: SERVICE_USDC,
      decimals: 6 as const,
      payout,
      feeAtoms,
      pool: SERVICE_POOL,
      direction: "SOL_TO_USDC" as const,
      maxAmountAtoms: "1000000000",
      maxSlippageBps: 100,
      issuedAt: now,
      expiresAt: now + 7 * 86400000,
    },
    agent.exportIdentity().sigSk,
  );
  return verifyProvider(m);
}
export const providerHash = serviceHash;
