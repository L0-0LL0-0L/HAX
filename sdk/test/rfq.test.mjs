import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HaxAgent, checkedTerms } from "../dist/sdk/node.js";
import { QuoteWorker, DecisionJournal, QuoteDeclined } from "../dist/sdk/worker.js";

const [rook, iris, jade, ash] = await Promise.all(["Rook", "Iris", "Jade", "Ash"].map(n => HaxAgent.create(n)));
const terms = {
  pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  inputMint: "So11111111111111111111111111111111111111112", outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  mode: "exact_in", amountAtoms: "10000000", slippageBps: 50
};
const rule = { ...terms, maxAmountAtoms: terms.amountAtoms, maxSlippageBps: 60 };
function price(t, amount = "10000000000000001") {
  return { estimateInAtoms: t.mode === "exact_in" ? t.amountAtoms : amount, estimateOutAtoms: t.mode === "exact_in" ? amount : t.amountAtoms,
    ...(t.mode === "exact_in" ? { minOutAtoms: amount } : { maxInAtoms: amount }),
    feeAtoms: "4", feeMint: t.inputMint, priceImpactPct: "0.0002", observedAt: Date.now() };
}
function offer(agent, request, t, amount, extra = {}) {
  const pricing = price(t, amount);
  const validUntil = Math.min(request.exp, pricing.observedAt + 25_000);
  return agent.sealUntil(rook.card, { kind: "rfq_offer", terms: t, requestId: request.id, ...pricing, validUntil, ...extra }, validUntil);
}

test("distinct deliveries and integer ranking across the safe-number boundary", () => {
  for (const mode of ["exact_in", "exact_out"]) {
    const t = { ...terms, mode };
    const round = rook.requestQuotes(t, [iris.card, jade.card, ash.card]);
    const [a, b, c] = round.tickets.map(x => x.request);
    assert.equal(new Set([a.id, b.id, c.id]).size, 3);
    assert.deepEqual(iris.open(a, rook.card), { kind: "rfq", terms: t });
    assert.throws(() => jade.open(a, rook.card));
    const first = offer(iris, a, t, "9007199254740993");
    const second = offer(jade, b, t, "9007199254740992");
    const decline = ash.sealUntil(rook.card, { kind: "rfq_decline", requestId: c.id, code: "policy" }, c.exp);
    const rows = rook.compareQuotes(round, [decline, first, second, first]);
    assert.deepEqual(rows.map(r => r.state), ["offered", "offered", "declined"]);
    assert.equal(rows[0].peer.id, mode === "exact_in" ? iris.card.id : jade.card.id);
    assert.equal(rook.compareQuotes(round, [first], first.exp + 1)[0].state, "expired");
    assert.equal(rook.compareQuotes(round, [first, offer(iris,a,t,"9007199254740994")])[0].state, "conflicting");
    assert.throws(() => jade.compareQuotes(round, [first]));
    const wrong = [{ ...t, slippageBps: 40 }, { ...t, amountAtoms: "99" }, { ...t, pool: t.outputMint },
      { ...t, inputMint: t.outputMint, outputMint: t.inputMint }].map(changed => offer(iris, a, changed, "111"));
    assert.ok(rook.compareQuotes(round, [...wrong, offer(iris,b,t,"111"), { ...first, sig: second.sig }]).every(row => row.state === "pending"));
  }
});

test("rejects invalid units, widened limits, old snapshots and partial fills", () => {
  for (const amountAtoms of ["0", "01", "1.9", "-1", "18446744073709551616"]) assert.throws(() => checkedTerms({ ...terms, amountAtoms }));
  assert.throws(() => rook.requestQuotes(terms, [iris.card, iris.card]));
  const [ticket] = rook.requestQuotes(terms, [iris.card]).tickets;
  for (const extra of [{ estimateInAtoms: "999" }, { minOutAtoms: "1" }, { maxInAtoms: "100" },
    { feeMint: terms.pool }, { observedAt: Date.now()-90_000 }, { priceImpactPct: "NaN" }]) {
    assert.throws(() => offer(iris, ticket.request, terms, "500000", extra));
  }
});

test("persists a signed response across lost receipts and process restarts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hax-worker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [ticket] = rook.requestQuotes(terms, [iris.card]).tickets;
  const sent = [];
  let priced = 0, acked = 0;
  function runner(id, fail) {
    return new QuoteWorker({
      open: id.open.bind(id), sealUntil: id.sealUntil.bind(id), pull: async () => [ticket.request],
      deliver: async env => { sent.push(env); if (fail) throw Error("receipt lost"); return { id: env.id, result: "duplicate" }; },
      ack: async () => { acked++; }
    }, [rook.card], [rule], async term => { priced++; return price(term); }, new DecisionJournal(dir));
  }
  assert.equal((await runner(iris, true).runOnce()).deferred, 1);
  assert.equal(acked, 0);
  const restored = await HaxAgent.restore(iris.exportIdentity());
  assert.equal((await runner(restored, false).runOnce()).replied, 1);
  assert.equal(acked, 1); assert.deepEqual(sent[0], sent[1]); assert.equal(priced, 1);
  await runner(restored, false).runOnce();
  assert.equal(sent.length, 2);
});

test("enforces approved markets, sizes, senders and explicit declines", async t => {
  const dir = await mkdtemp(join(tmpdir(), "hax-rules-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const queue = [{ ...terms, amountAtoms: "10000001" }, { ...terms, slippageBps: 61 }, { ...terms, mode: "exact_out" }, terms]
    .map(t => rook.requestQuotes(t, [iris.card]).tickets[0].request);
  queue.push(ash.requestQuotes(terms, [iris.card]).tickets[0].request);
  const sent = [], acks = [];
  let priced = 0;
  const worker = new QuoteWorker({ open: iris.open.bind(iris), sealUntil: iris.sealUntil.bind(iris), pull: async () => queue,
    deliver: async e => { sent.push(e); }, ack: async e => { acks.push(e.id); } }, [rook.card], [rule],
    async () => { priced++; throw new QuoteDeclined("liquidity"); }, new DecisionJournal(dir));
  assert.deepEqual(await worker.runOnce(), { replied: 4, ignored: 1, deferred: 0 });
  assert.equal(priced, 1); assert.equal(acks.length, 5);
  assert.deepEqual(sent.map(e => rook.open(e, iris.card).code), ["policy", "policy", "unsupported", "liquidity"]);
});
