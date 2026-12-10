import { isSolanaAddress } from "./solana-address.js";

export type RfqTerms = {
  pool: string; inputMint: string; outputMint: string;
  mode: "exact_in" | "exact_out"; amountAtoms: string; slippageBps: number;
};
export type Offer = {
  kind: "rfq_offer"; requestId: string; terms: RfqTerms;
  estimateInAtoms: string; estimateOutAtoms: string; minOutAtoms?: string; maxInAtoms?: string;
  feeAtoms: string; feeMint: string; priceImpactPct: string; observedAt: number; validUntil: number;
};
export const declineCodes = ["unsupported", "policy", "liquidity", "stale", "unavailable"] as const;
export type DeclineCode = typeof declineCodes[number];
export type Decline = { kind: "rfq_decline"; requestId: string; code: DeclineCode };
export type RfqMessage = { kind: "rfq"; terms: RfqTerms } | Offer | Decline;
export const MAX_QUOTE_AGE = 60_000;
const U64 = 18446744073709551615n;

export function isAtoms(value: unknown, allowZero = false): value is string {
  return typeof value === "string" && value.length <= 20 && /^(0|[1-9]\d*)$/.test(value) &&
    (allowZero || value !== "0") && BigInt(value) <= U64;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid RFQ object.");
  return value as Record<string, unknown>;
}
export function checkedTerms(value: unknown): RfqTerms {
  const t = object(value);
  for (const k of ["pool", "inputMint", "outputMint"]) {
    const address = t[k];
    if (typeof address !== "string" || address !== address.trim() || !isSolanaAddress(address)) throw new Error("Invalid " + k + " address.");
  }
  if (t["inputMint"] === t["outputMint"] || (t["mode"] !== "exact_in" && t["mode"] !== "exact_out") ||
      !isAtoms(t["amountAtoms"]) || typeof t["slippageBps"] !== "number" || !Number.isInteger(t["slippageBps"]) ||
      t["slippageBps"] < 0 || t["slippageBps"] > 10_000) throw new Error("Invalid quote size, direction or slippage.");
  return { pool: t["pool"] as string, inputMint: t["inputMint"] as string, outputMint: t["outputMint"] as string,
    mode: t["mode"], amountAtoms: t["amountAtoms"], slippageBps: t["slippageBps"] };
}
export function sameTerms(a: RfqTerms, b: RfqTerms): boolean {
  return a.pool === b.pool && a.inputMint === b.inputMint && a.outputMint === b.outputMint &&
    a.mode === b.mode && a.amountAtoms === b.amountAtoms && a.slippageBps === b.slippageBps;
}
export function checkedRfq(raw: unknown, now = Date.now()): RfqMessage {
  const x = object(raw);
  const kind = x["kind"];
  if (kind === "rfq") return { kind, terms: checkedTerms(x["terms"]) };
  const requestId = x["requestId"];
  if (typeof requestId !== "string" || !/^[a-f0-9]{32}$/.test(requestId)) throw new Error("Invalid quote request ID.");
  if (kind === "rfq_decline" && declineCodes.includes(x["code"] as DeclineCode)) {
    return { kind, requestId, code: x["code"] as DeclineCode };
  }
  if (kind !== "rfq_offer") throw new Error("Invalid quote response.");
  const terms = checkedTerms(x["terms"]);
  const { estimateInAtoms, estimateOutAtoms, feeAtoms, feeMint, priceImpactPct, observedAt, validUntil } = x;
  if (!isAtoms(estimateInAtoms) || !isAtoms(estimateOutAtoms) || !isAtoms(feeAtoms, true) ||
      (feeMint !== terms.inputMint && feeMint !== terms.outputMint) || typeof priceImpactPct !== "string" ||
      priceImpactPct.length > 32 || !/^(0|[1-9]\d*)(\.\d{1,18})?$/.test(priceImpactPct)) throw new Error("Invalid quote economics.");
  if (typeof observedAt !== "number" || typeof validUntil !== "number" || !Number.isSafeInteger(observedAt) ||
      !Number.isSafeInteger(validUntil) || observedAt > now + 2_000 || validUntil <= now || validUntil <= observedAt ||
      validUntil > observedAt + MAX_QUOTE_AGE) throw new Error("Quote is stale or has invalid timestamps.");
  const common = { kind, requestId, terms, estimateInAtoms, estimateOutAtoms, feeAtoms, feeMint: feeMint as string, priceImpactPct, observedAt, validUntil } as const;
  const bps = BigInt(terms.slippageBps);
  if (terms.mode === "exact_in") {
    const bound = x["minOutAtoms"];
    if (terms.amountAtoms !== estimateInAtoms || !isAtoms(bound) || x["maxInAtoms"] !== undefined ||
        BigInt(bound) > BigInt(estimateOutAtoms) || BigInt(bound) < BigInt(estimateOutAtoms) * (10_000n - bps) / 10_000n) {
      throw new Error("Offer does not cover the exact input and minimum output.");
    }
    return { ...common, minOutAtoms: bound };
  }
  const bound = x["maxInAtoms"];
  if (terms.amountAtoms !== estimateOutAtoms || !isAtoms(bound) || x["minOutAtoms"] !== undefined ||
      BigInt(bound) < BigInt(estimateInAtoms) || BigInt(bound) > (BigInt(estimateInAtoms) * (10_000n + bps) + 9_999n) / 10_000n) {
    throw new Error("Offer does not cover the exact output and maximum input.");
  }
  return { ...common, maxInAtoms: bound };
}
