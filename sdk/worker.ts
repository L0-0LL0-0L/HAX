import { isHealthRequest, healthResponse } from "./health.js";
import { mkdir, open, readdir, readFile, link, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { verifyCard, type Envelope, type SignedCard } from "../src/lib/hax-crypto.js";
import { checkedRfq, MAX_QUOTE_AGE, type DeclineCode, type Offer, type RfqTerms } from "../src/lib/rfq.js";
import { HaxAgent } from "./node.js";

export type Pricing = Omit<Offer, "kind" | "terms" | "requestId" | "validUntil"> & { snapshotSlot?: number };
export type Pricer = (terms: RfqTerms) => Promise<Pricing>;
export class QuoteDeclined extends Error {
  constructor(readonly code: DeclineCode) { super(code); }
}
export type MarketRule = Pick<RfqTerms, "pool" | "inputMint" | "outputMint" | "mode"> &
  { maxAmountAtoms: string; maxSlippageBps: number };
type Decision = { expires: number; response: Envelope | null };
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException)?.code;

/** Immutable decisions on a private local filesystem. Concurrent workers reuse the winning envelope. */
export class DecisionJournal {
  constructor(private readonly dir: string) {}
  async read(key: string): Promise<Decision | null> {
    try { return JSON.parse(await readFile(join(this.dir, key), "utf8")) as Decision; }
    catch (error) { if (codeOf(error) === "ENOENT") return null; throw error; }
  }
  async save(key: string, decision: Decision): Promise<Decision> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, "." + randomUUID());
    const file = await open(tmp, "wx", 0o600);
    try {
      try { await file.writeFile(JSON.stringify(decision)); await file.sync(); } finally { await file.close(); }
      try { await link(tmp, join(this.dir, key)); } catch (error) { if (codeOf(error) !== "EEXIST") throw error; }
      const dir = await open(this.dir, "r");
      try { await dir.sync(); } finally { await dir.close(); }
      return (await this.read(key)) ?? decision;
    } finally { await unlink(tmp); }
  }
  async prune(now = Date.now()) {
    const names = await readdir(this.dir).catch((error: unknown) => { if (codeOf(error) === "ENOENT") return []; throw error; });
    for (const name of names) {
      if (!/^[a-f0-9]{20}-[a-f0-9]{20}-[a-f0-9]{32}(?:\.delivered)?$/.test(name)) continue;
      const record = await this.read(name);
      if (record && record.expires <= now) await unlink(join(this.dir, name)).catch((error: unknown) => { if (codeOf(error) !== "ENOENT") throw error; });
    }
  }
}

export class QuoteWorker {
  private readonly peers: Map<string, SignedCard>;
  constructor(private readonly agent: HaxAgent, peers: SignedCard[], private readonly rules: MarketRule[],
    private readonly price: Pricer, private readonly journal: DecisionJournal) {
    const verified = peers.map(verifyCard);
    this.peers = new Map(verified.map(p => [p.id, p]));
    if (this.peers.size !== peers.length || !peers.length || !rules.length) throw new Error("Configure distinct trusted cards and at least one market rule.");
    for (const rule of rules) checkedRfq({ kind: "rfq", terms: { ...rule, amountAtoms: rule.maxAmountAtoms, slippageBps: rule.maxSlippageBps } });
  }
  private async decide(request: Envelope): Promise<Decision> {
    const expires = request.exp;
    const peer = this.peers.get(request.from);
    if (!peer) return { expires, response: null };
    let message;
    try { message = this.agent.open(request, peer); } catch { return { expires, response: null }; }
    if (message.kind === "text" && isHealthRequest(message.body)) return { expires, response: healthResponse(this.agent,peer,request,"quote") };
    if (message.kind !== "rfq") return { expires, response: null };
    const t = message.terms;
    try {
      const market = this.rules.filter(r => r.pool === t.pool && r.inputMint === t.inputMint && r.outputMint === t.outputMint && r.mode === t.mode);
      if (!market.length) throw new QuoteDeclined("unsupported");
      if (!market.some(r => BigInt(t.amountAtoms) <= BigInt(r.maxAmountAtoms) && t.slippageBps <= r.maxSlippageBps)) throw new QuoteDeclined("policy");
      const pricing = await this.price(t);
      const now = Date.now();
      const validUntil = Math.min(expires, pricing.observedAt + MAX_QUOTE_AGE);
      if (!Number.isSafeInteger(pricing.observedAt) || pricing.observedAt > now + 2_000 || validUntil <= now + 1000) throw new QuoteDeclined("stale");
      const { snapshotSlot: _snapshotSlot, ...quotePricing } = pricing;
      const offer: Offer = { ...quotePricing, kind: "rfq_offer", requestId: request.id, terms: t, validUntil };
      return { expires, response: this.agent.sealUntil(peer, offer, validUntil) };
    } catch (error) {
      if (expires <= Date.now() + 25) return { expires, response: null };
      const code = error instanceof QuoteDeclined ? error.code : "unavailable";
      return { expires, response: this.agent.sealUntil(peer, { kind: "rfq_decline", requestId: request.id, code }, expires) };
    }
  }
  /** Use a dedicated identity. Unrelated messages are durably recorded as ignored before ACK. */
  async runOnce() {
    const stats = { replied: 0, ignored: 0, deferred: 0 };
    for (const request of await this.agent.pull()) {
      if (request.exp <= Date.now()) continue;
      const key = request.to + "-" + request.from + "-" + request.id;
      let decision = await this.journal.read(key);
      if (!decision) decision = await this.journal.save(key, await this.decide(request));
      const deliveredKey = key + ".delivered";
      const accepted = decision.response && await this.journal.read(deliveredKey);
      if (decision.response && !accepted && decision.response.exp <= Date.now()) { stats.deferred++; continue; }
      try {
        if (decision.response && !accepted) {
          await this.agent.deliver(decision.response);
          await this.journal.save(deliveredKey, { expires: request.exp, response: null });
        }
        await this.agent.ack(request);
        if (decision.response) stats.replied++; else stats.ignored++;
      } catch { stats.deferred++; }
    }
    await this.journal.prune();
    return stats;
  }
}
