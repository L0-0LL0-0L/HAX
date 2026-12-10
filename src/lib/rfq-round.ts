import { temporalError, verifyCard, verifyEnvelope, type Envelope, type SignedCard } from "./hax-crypto.js";
import { checkedRfq, checkedTerms, sameTerms, type Decline, type Offer, type RfqMessage, type RfqTerms } from "./rfq.js";

export type QuoteTicket = { peer: SignedCard; request: Envelope };
export type QuoteRound = { from: string; terms: RfqTerms; tickets: QuoteTicket[] };
export type QuoteResult =
  | { state: "offered"; peer: SignedCard; offer: Offer }
  | { state: "declined"; peer: SignedCard; decline: Decline }
  | { state: "pending" | "expired" | "conflicting"; peer: SignedCard };

export function createQuoteRound(from: string, terms: RfqTerms, peers: SignedCard[],
  seal: (peer: SignedCard, request: Extract<RfqMessage, { kind: "rfq" }>) => Envelope): QuoteRound {
  const canonical = checkedTerms(terms);
  const cards = peers.map(verifyCard);
  if (!cards.length || cards.length > 16 || cards.some(p => p.id === from) || new Set(cards.map(p => p.id)).size !== cards.length) {
    throw new Error("Choose 1–16 distinct counterparties other than the sender.");
  }
  return { from, terms: canonical, tickets: cards.map(peer => ({ peer, request: seal(peer, { kind: "rfq", terms: canonical }) })) };
}
export function compareQuoteRound(round: QuoteRound, inbox: Envelope[],
  open: (envelope: Envelope, peer: SignedCard, atTime: number) => unknown, now = Date.now()): QuoteResult[] {
  const terms = checkedTerms(round.terms);
  const results = round.tickets.map(({ peer, request }): QuoteResult => {
    const card = verifyCard(peer);
    if (request.from !== round.from || request.to !== card.id || !verifyEnvelope(request)) throw new Error("Invalid outgoing quote ticket.");
    if (temporalError(request, now)) return { state: "expired", peer: card };
    const replies = new Map<string, Offer | Decline>();
    const expiredIds = new Set<string>();
    for (const env of inbox) {
      if (env.from !== card.id || env.fromSig !== card.sig || env.to !== round.from) continue;
      const atTime = Math.min(now, env.exp - 1);
      if (temporalError(env, atTime)) continue;
      try {
        const msg = checkedRfq(open(env, card, atTime), atTime);
        if (msg.kind === "rfq" || msg.requestId !== request.id || env.exp > request.exp) continue;
        if (msg.kind === "rfq_offer" && (!sameTerms(terms, msg.terms) || msg.validUntil > request.exp || msg.validUntil < env.exp)) continue;
        if (env.exp <= now) expiredIds.add(env.id);
        else replies.set(env.id, msg);
      } catch { /* Invalid and unrelated deliveries cannot enter a comparison. */ }
    }
    if (replies.size + expiredIds.size > 1) return { state: "conflicting", peer: card };
    const reply = replies.values().next().value;
    if (!reply) return { state: expiredIds.size ? "expired" : "pending", peer: card };
    return reply.kind === "rfq_offer" ? { state: "offered", peer: card, offer: reply } : { state: "declined", peer: card, decline: reply };
  });
  const exactIn = terms.mode === "exact_in";
  return results.sort((a, b) => {
    if (a.state !== "offered" || b.state !== "offered") return Number(b.state === "offered") - Number(a.state === "offered");
    const x = BigInt(exactIn ? a.offer.minOutAtoms! : a.offer.maxInAtoms!);
    const y = BigInt(exactIn ? b.offer.minOutAtoms! : b.offer.maxInAtoms!);
    return x === y ? 0 : ((x > y) === exactIn ? -1 : 1);
  });
}
