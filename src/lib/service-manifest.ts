import { PublicKey } from "@solana/web3.js";
import { verifyCard } from "./hax-crypto";
import { verifyServiceManifest, type ServiceManifest } from "./service-wire";
export function approvedService(
  raw: unknown,
  now = Date.now(),
): ServiceManifest {
  const m = verifyServiceManifest(raw, verifyCard, now);
  if (!PublicKey.isOnCurve(new PublicKey(m.payout).toBytes()))
    throw Error("Provider payout must be a public wallet.");
  return m;
}
