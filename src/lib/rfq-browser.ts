// Private RFQ wire payloads, strict u64/freshness validation, round binding, and BigInt ranking.
import { MAX_TTL_MS, open, verifyEnvelope, type Envelope, type Identity } from "./hax-crypto";
import { isSolanaAddress, type HaxPayload } from "./meteora";

export const RFQ_REQUEST_TTL_MS = 5 * 60_000;
export const RFQ_OFFER_MAX_AGE_MS = 60_000;
export const RFQ_FUTURE_SKEW_MS = 2_000;
export const U64_MAX = (1n << 64n) - 1n;
export const K_RFQ_ROUNDS = "hax.rfq.rounds.v1";

const HEX32 = /^[0-9a-f]{32}$/;
const CANONICAL_UINT = /^(0|[1-9]\d*)$/;
const PRICE_IMPACT_RE = /^(0|[1-9]\d*)(\.\d{1,18})?$/;

export type RfqMode = "exact_in" | "exact_out";
export const RFQ_DECLINE_CODES = ["unsupported", "policy", "liquidity", "stale", "unavailable"] as const;
export type RfqDeclineCode = (typeof RFQ_DECLINE_CODES)[number];

export type RfqTerms = {
  pool: string;
  inputMint: string;
  outputMint: string;
  mode: RfqMode;
  amountAtoms: string;
  slippageBps: number;
};

export type RfqPayload = { kind: "rfq"; terms: RfqTerms };
export type RfqOfferPayload = {
  kind: "rfq_offer";
  requestId: string;
  terms: RfqTerms;
  estimateInAtoms: string;
  estimateOutAtoms: string;
  minOutAtoms?: string;
  maxInAtoms?: string;
  feeAtoms: string;
  feeMint: string;
  priceImpactPct: string;
  observedAt: number;
  validUntil: number;
};
export type RfqDeclinePayload = { kind: "rfq_decline"; requestId: string; code: RfqDeclineCode };

export function validateAtoms(v: unknown, allowZero = false): string | null {
  if (typeof v !== "string" || v.length > 20 || !CANONICAL_UINT.test(v)) return "Use a canonical unsigned integer in base units.";
  const n = BigInt(v);
  if (!allowZero && n <= 0n) return "Must be greater than zero.";
  if (n > U64_MAX) return "Exceeds u64 maximum.";
  return null;
}

export function validateSlippageBps(v: unknown): string | null {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 10_000) return "Slippage must be an integer 0–10000 bps.";
  return null;
}

export function validatePriceImpactPct(v: unknown): string | null {
  if (typeof v !== "string" || !PRICE_IMPACT_RE.test(v)) return "Price impact must be a non-negative decimal string.";
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 100) return "Price impact must be between 0 and 100.";
  return null;
}

export function validateRfqTerms(terms: unknown): Record<string, string> {
  const e: Record<string, string> = {};
  if (!terms || typeof terms !== "object") return { terms: "Missing RFQ terms." };
  const t = terms as Partial<RfqTerms>;
  if (typeof t.pool !== "string" || !isSolanaAddress(t.pool) || t.pool !== t.pool.trim()) e["pool"] = "Invalid Solana pool address.";
  if (typeof t.inputMint !== "string" || !isSolanaAddress(t.inputMint) || t.inputMint !== t.inputMint.trim()) e["inputMint"] = "Invalid Solana input mint.";
  if (typeof t.outputMint !== "string" || !isSolanaAddress(t.outputMint) || t.outputMint !== t.outputMint.trim()) e["outputMint"] = "Invalid Solana output mint.";
  if (!e["inputMint"] && !e["outputMint"] && t.inputMint === t.outputMint) e["outputMint"] = "Output mint must differ from input mint.";
  if (t.mode !== "exact_in" && t.mode !== "exact_out") e["mode"] = "Mode must be exact_in or exact_out.";
  const amt = validateAtoms(t.amountAtoms, false);
  if (amt) e["amountAtoms"] = amt;
  const bps = validateSlippageBps(t.slippageBps);
  if (bps) e["slippageBps"] = bps;
  return e;
}

export function termsEqual(a: RfqTerms, b: RfqTerms): boolean {
  return (
    a.pool === b.pool &&
    a.inputMint === b.inputMint &&
    a.outputMint === b.outputMint &&
    a.mode === b.mode &&
    a.amountAtoms === b.amountAtoms &&
    a.slippageBps === b.slippageBps
  );
}

export function validateRfqOffer(p: unknown, now = Date.now(), requestExp?: number): Record<string, string> {
  const e: Record<string, string> = {};
  if (!p || typeof p !== "object") return { offer: "Invalid offer payload." };
  const o = p as Partial<RfqOfferPayload>;
  if (o.kind !== "rfq_offer") return { kind: "Not an rfq_offer payload." };
  if (typeof o.requestId !== "string" || !HEX32.test(o.requestId)) e["requestId"] = "Request ID must be 32 lowercase hex chars.";
  const te = validateRfqTerms(o.terms);
  for (const [k, v] of Object.entries(te)) e[`terms.${k}`] = v;
  const ei = validateAtoms(o.estimateInAtoms, false);
  if (ei) e["estimateInAtoms"] = ei;
  const eo = validateAtoms(o.estimateOutAtoms, false);
  if (eo) e["estimateOutAtoms"] = eo;
  const fee = validateAtoms(o.feeAtoms, true);
  if (fee) e["feeAtoms"] = fee;
  if (typeof o.feeMint !== "string" || !isSolanaAddress(o.feeMint) || o.feeMint !== o.feeMint.trim()) e["feeMint"] = "Invalid Solana fee mint.";
  else if (o.terms && o.feeMint !== o.terms.inputMint && o.feeMint !== o.terms.outputMint) e["feeMint"] = "feeMint must match inputMint or outputMint.";
  const pi = validatePriceImpactPct(o.priceImpactPct);
  if (pi) e["priceImpactPct"] = pi;

  const termsValid = Object.keys(te).length === 0 && o.terms !== undefined;
  if (o.terms?.mode === "exact_in") {
    if (termsValid && !ei && BigInt(o.estimateInAtoms!) !== BigInt(o.terms.amountAtoms)) {
      e["estimateInAtoms"] = "estimateInAtoms must equal requested amountAtoms.";
    }
    const mo = validateAtoms(o.minOutAtoms, false);
    if (mo) e["minOutAtoms"] = mo;
    if (o.maxInAtoms !== undefined) e["maxInAtoms"] = "maxInAtoms is only allowed for exact_out.";
    if (!mo && !eo) {
      const minOut = BigInt(o.minOutAtoms!);
      const estOut = BigInt(o.estimateOutAtoms!);
      if (minOut > estOut) e["minOutAtoms"] = "minOutAtoms cannot exceed estimateOutAtoms.";
      else if (termsValid) {
        const floorBound = (estOut * (10_000n - BigInt(o.terms.slippageBps))) / 10_000n;
        if (minOut < floorBound) e["minOutAtoms"] = "minOutAtoms violates requested slippage bound.";
      }
    }
  } else if (o.terms?.mode === "exact_out") {
    if (termsValid && !eo && BigInt(o.estimateOutAtoms!) !== BigInt(o.terms.amountAtoms)) {
      e["estimateOutAtoms"] = "estimateOutAtoms must equal requested amountAtoms.";
    }
    const mi = validateAtoms(o.maxInAtoms, false);
    if (mi) e["maxInAtoms"] = mi;
    if (o.minOutAtoms !== undefined) e["minOutAtoms"] = "minOutAtoms is only allowed for exact_in.";
    if (!mi && !ei) {
      const maxIn = BigInt(o.maxInAtoms!);
      const estIn = BigInt(o.estimateInAtoms!);
      if (maxIn < estIn) e["maxInAtoms"] = "maxInAtoms cannot be below estimateInAtoms.";
      else if (termsValid) {
        const ceilBound = (estIn * (10_000n + BigInt(o.terms.slippageBps)) + 9_999n) / 10_000n;
        if (maxIn > ceilBound) e["maxInAtoms"] = "maxInAtoms violates requested slippage bound.";
      }
    }
  }

  if (typeof o.observedAt !== "number" || !Number.isSafeInteger(o.observedAt)) e["observedAt"] = "observedAt must be a Unix ms integer.";
  if (typeof o.validUntil !== "number" || !Number.isSafeInteger(o.validUntil)) e["validUntil"] = "validUntil must be a Unix ms integer.";
  if (!e["observedAt"] && !e["validUntil"]) {
    const obs = o.observedAt!;
    const val = o.validUntil!;
    if (val <= obs) e["validUntil"] = "validUntil must be after observedAt.";
    else if (val > obs + RFQ_OFFER_MAX_AGE_MS) e["validUntil"] = "validUntil exceeds observedAt + 60s.";
    if (now - obs > RFQ_OFFER_MAX_AGE_MS) e["observedAt"] = "Offer is stale (>60s old).";
    else if (obs > now + RFQ_FUTURE_SKEW_MS) e["observedAt"] = "observedAt is too far in the future (>2s).";
    if (val <= now) e["validUntil"] = "Offer has expired.";
    if (requestExp !== undefined) {
      if (requestExp <= now) e["requestExp"] = "Original RFQ has expired.";
      else if (val > requestExp) e["validUntil"] = "Offer validUntil exceeds original RFQ expiry.";
    }
  }
  return e;
}

export function validateRfqDecline(p: unknown): Record<string, string> {
  const e: Record<string, string> = {};
  if (!p || typeof p !== "object") return { decline: "Invalid decline payload." };
  const d = p as Partial<RfqDeclinePayload>;
  if (d.kind !== "rfq_decline") return { kind: "Not an rfq_decline payload." };
  if (typeof d.requestId !== "string" || !HEX32.test(d.requestId)) e["requestId"] = "Request ID must be 32 lowercase hex chars.";
  if (typeof d.code !== "string" || !(RFQ_DECLINE_CODES as readonly string[]).includes(d.code)) e["code"] = "Unknown decline code.";
  return e;
}

export type RfqPeerLeg = {
  peerId: string;
  peerName: string;
  peerSig: string;
  requestId: string;
  requestExp: number;
  sentAt: number;
  deliveryStatus: "pending" | "queued" | "duplicate" | "failed";
  deliveryError?: string;
  envelope?: Envelope;
};

export type RfqRound = {
  routeOwned?: boolean;
  id: string;
  createdAt: number;
  senderId: string;
  terms: RfqTerms;
  poolName?: string;
  inputSymbol?: string;
  outputSymbol?: string;
  peers: RfqPeerLeg[];
};

export type SentLookup = Record<string, { from: string; to: string; exp: number; payload: HaxPayload }>;

export type PeerEvaluation = {
  leg: RfqPeerLeg;
  state: "awaiting" | "offered" | "declined" | "invalid" | "expired" | "unbound";
  reason?: string;
  offer?: RfqOfferPayload;
  decline?: RfqDeclinePayload;
  expiresInMs?: number;
  responseAt?: number;
};

export type RankedOffer = {
  rank: number;
  leg: RfqPeerLeg;
  offer: RfqOfferPayload;
  expiresInMs: number;
};

export type RoundEvaluation = {
  peers: PeerEvaluation[];
  ranked: RankedOffer[];
  expired: boolean;
};

export function rankOffers(mode: RfqMode, items: Omit<RankedOffer, "rank">[]): RankedOffer[] {
  const sorted = [...items].sort((a, b) => {
    if (mode === "exact_in") {
      const d = BigInt(b.offer.minOutAtoms!) - BigInt(a.offer.minOutAtoms!);
      if (d !== 0n) return d > 0n ? 1 : -1;
      const est = BigInt(b.offer.estimateOutAtoms) - BigInt(a.offer.estimateOutAtoms);
      if (est !== 0n) return est > 0n ? 1 : -1;
    } else {
      const d = BigInt(a.offer.maxInAtoms!) - BigInt(b.offer.maxInAtoms!);
      if (d !== 0n) return d > 0n ? 1 : -1;
      const est = BigInt(a.offer.estimateInAtoms) - BigInt(b.offer.estimateInAtoms);
      if (est !== 0n) return est > 0n ? 1 : -1;
    }
    const fee = BigInt(a.offer.feeAtoms) - BigInt(b.offer.feeAtoms);
    if (fee !== 0n) return fee > 0n ? 1 : -1;
    return b.offer.observedAt - a.offer.observedAt;
  });
  return sorted.map((item, i) => ({ ...item, rank: i + 1 }));
}

function canonicalResponseKey(p: RfqOfferPayload | RfqDeclinePayload): string {
  if (p.kind === "rfq_decline") return JSON.stringify(["rfq_decline", p.requestId, p.code]);
  return JSON.stringify([
    "rfq_offer", p.requestId, p.terms, p.estimateInAtoms, p.estimateOutAtoms,
    p.minOutAtoms ?? null, p.maxInAtoms ?? null, p.feeAtoms, p.feeMint,
    p.priceImpactPct, p.observedAt, p.validUntil,
  ]);
}

function openPossiblyExpired(sender: Identity, env: Envelope, peer: { name: string; id: string; sig: string }, now: number): { payload: HaxPayload; envExpired: boolean } | null {
  try {
    return { payload: open(sender, env, { ...peer, kem: "" }, now), envExpired: false };
  } catch {
    if (env.exp <= now && env.exp > env.ts && env.exp - env.ts <= MAX_TTL_MS) {
      try {
        return { payload: open(sender, env, { ...peer, kem: "" }, env.exp - 1), envExpired: true };
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function evaluateRound(
  round: RfqRound,
  ctx: {
    sender: Identity | undefined;
    sent: SentLookup;
    relayRecords: Array<{ env: Envelope; acceptedAt: number }>;
    now?: number;
  },
): RoundEvaluation {
  const now = ctx.now ?? Date.now();
  const validForRanking: Omit<RankedOffer, "rank">[] = [];
  const peers: PeerEvaluation[] = [];
  const allExpired = round.peers.every((l) => l.requestExp <= now);

  for (const leg of round.peers) {
    if (!ctx.sender || ctx.sender.id !== round.senderId) {
      peers.push({ leg, state: "unbound", reason: "Origin sender key is not on this device." });
      continue;
    }
    const sentMeta = ctx.sent[leg.requestId];
    const outEnv = leg.envelope ?? ctx.relayRecords.find((r) => r.env.from === round.senderId && r.env.id === leg.requestId)?.env;
    const sentBound =
      sentMeta !== undefined &&
      outEnv !== undefined &&
      verifyEnvelope(outEnv) &&
      outEnv.from === round.senderId &&
      outEnv.fromSig === ctx.sender.sig &&
      outEnv.to === leg.peerId &&
      outEnv.id === leg.requestId &&
      outEnv.exp === leg.requestExp &&
      sentMeta.from === round.senderId &&
      sentMeta.to === leg.peerId &&
      sentMeta.exp === leg.requestExp &&
      sentMeta.payload.kind === "rfq" &&
      termsEqual(sentMeta.payload.terms, round.terms);
    if (!sentBound) {
      peers.push({ leg, state: "unbound", reason: "Verified original outgoing RFQ envelope missing or mismatched." });
      continue;
    }

    const candidates = ctx.relayRecords
      .filter((r) => r.env.to === round.senderId && r.env.from === leg.peerId)
      .sort((a, b) => b.env.ts - a.env.ts || b.acceptedAt - a.acceptedAt);

    const seen = new Map<string, { payload: RfqOfferPayload | RfqDeclinePayload; env: Envelope; envExpired: boolean; receivedAt: number }>();
    let invalidReason: string | null = null;

    for (const rec of candidates) {
      if (rec.env.fromSig !== leg.peerSig) {
        invalidReason ??= "Sender signing key does not match pinned peer card.";
        continue;
      }
      const opened = openPossiblyExpired(ctx.sender, rec.env, { name: leg.peerName, id: leg.peerId, sig: leg.peerSig }, now);
      if (!opened) continue;
      const { payload, envExpired } = opened;
      if ((payload.kind !== "rfq_offer" && payload.kind !== "rfq_decline") || payload.requestId !== leg.requestId) continue;
      const key = canonicalResponseKey(payload);
      const prev = seen.get(key);
      // Identical redeliveries count once; prefer a non-expired envelope if redelivered.
      if (!prev || (prev.envExpired && !envExpired)) {
        seen.set(key, { payload, env: rec.env, envExpired, receivedAt: Math.min(prev?.receivedAt ?? rec.acceptedAt, rec.acceptedAt) });
      } else if (prev) {
        prev.receivedAt = Math.min(prev.receivedAt, rec.acceptedAt);
      }
    }

    if (seen.size > 1) {
      peers.push({ leg, state: "invalid", reason: "Conflicting authenticated responses from peer." });
      continue;
    }

    const only = seen.values().next().value;
    if (!only) {
      if (invalidReason) peers.push({ leg, state: "invalid", reason: invalidReason });
      else if (leg.requestExp <= now) peers.push({ leg, state: "expired", reason: "RFQ expired." });
      else peers.push({ leg, state: "awaiting" });
      continue;
    }

    if (only.payload.kind === "rfq_decline") {
      const de = validateRfqDecline(only.payload);
      if (Object.keys(de).length > 0) peers.push({ leg, state: "invalid", reason: Object.values(de)[0] ?? "Invalid decline." });
      else if (only.envExpired) peers.push({ leg, state: "expired", decline: only.payload, reason: `Expired decline (${only.payload.code}).` });
      else peers.push({ leg, state: "declined", decline: only.payload, reason: only.payload.code, responseAt: only.receivedAt });
      continue;
    }

    const offer = only.payload;
    if (!termsEqual(offer.terms, round.terms)) {
      peers.push({ leg, state: "invalid", reason: "Offer terms do not match original RFQ." });
      continue;
    }
    if (only.env.exp > leg.requestExp || only.env.exp > offer.validUntil) {
      peers.push({ leg, state: "invalid", reason: "Incoming envelope deadline exceeds request expiry or offer validUntil." });
      continue;
    }
    const oe = validateRfqOffer(offer, now, leg.requestExp);
    if (Object.keys(oe).length > 0 || only.envExpired) {
      const expiryKeys = new Set(["observedAt", "validUntil", "requestExp"]);
      const errKeys = Object.keys(oe);
      const onlyExpiry =
        errKeys.every((k) => expiryKeys.has(k)) &&
        offer.validUntil > offer.observedAt &&
        offer.validUntil <= offer.observedAt + RFQ_OFFER_MAX_AGE_MS &&
        offer.validUntil <= leg.requestExp &&
        offer.observedAt <= now + RFQ_FUTURE_SKEW_MS;
      if (onlyExpiry) {
        peers.push({ leg, state: "expired", offer, reason: "Offer expired or stale." });
      } else {
        peers.push({ leg, state: "invalid", reason: Object.values(oe)[0] ?? "Offer failed validation." });
      }
      continue;
    }

    const hardExp = Math.min(only.env.exp, offer.validUntil, offer.observedAt + RFQ_OFFER_MAX_AGE_MS, leg.requestExp);
    const expiresInMs = Math.max(0, hardExp - now);
    peers.push({ leg, state: "offered", offer, expiresInMs, responseAt: only.receivedAt });
    validForRanking.push({ leg, offer, expiresInMs });
  }

  return { peers, ranked: rankOffers(round.terms.mode, validForRanking), expired: allExpired };
}

export function loadRfqRounds(storage: Pick<Storage, "getItem">): RfqRound[] {
  try {
    const raw = storage.getItem(K_RFQ_ROUNDS);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is RfqRound =>
        Boolean(r) &&
        typeof r === "object" &&
        typeof (r as RfqRound).id === "string" &&
        typeof (r as RfqRound).senderId === "string" &&
        Number.isSafeInteger((r as RfqRound).createdAt) &&
        Array.isArray((r as RfqRound).peers) &&
        (r as RfqRound).peers.length > 0 && (r as RfqRound).peers.length <= 100 &&
        (r as RfqRound).peers.every(l => l && typeof l.peerId === "string" && typeof l.peerSig === "string" && typeof l.peerName === "string" && typeof l.requestId === "string" && /^[a-f0-9]{32}$/.test(l.requestId) && Number.isSafeInteger(l.requestExp) && Number.isSafeInteger(l.sentAt) && ["pending","queued","duplicate","failed"].includes(l.deliveryStatus) && (!l.envelope || verifyEnvelope(l.envelope) && l.envelope.id === l.requestId && l.envelope.from === (r as RfqRound).senderId && l.envelope.to === l.peerId && l.envelope.exp === l.requestExp)) &&
        Object.keys(validateRfqTerms((r as RfqRound).terms)).length === 0,
    );
  } catch {
    return [];
  }
}

export function saveRfqRounds(storage: Pick<Storage, "setItem">, rounds: RfqRound[]): void {
  storage.setItem(K_RFQ_ROUNDS, JSON.stringify(rounds.slice(0, 20)));
}
