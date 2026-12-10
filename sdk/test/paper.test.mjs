import test from "node:test";
import assert from "node:assert/strict";
import { startPaper, paperTick, scorecard } from "../dist/sdk/paper.js";
import { paperOrder, WSOL } from "../dist/src/lib/paper-order.js";
const start = 1770000000000;
const order = { kind: "paper_sell_v1", sol: "1", floor: "100", minutes: 10 };
const book = () => startPaper(paperOrder(order), start);
function market(at, rate) {
  return async ({ amountAtoms }) => {
    const output = (BigInt(amountAtoms) * BigInt(rate(amountAtoms))) / 1000n;
    return {
      estimateInAtoms: amountAtoms,
      estimateOutAtoms: String(output),
      minOutAtoms: String(output),
      observedAt: at,
      feeAtoms: "10",
      feeMint: WSOL,
      priceImpactPct: "0",
    };
  };
}
test("chooses a smaller eligible quote and keeps the benchmarks independent", async () => {
  const s = book(),
    quote = market(start, (n) => (n === "1000000000" ? 99 : 101));
  await paperTick(s, quote, () => start);
  await paperTick(s, quote, () => start);
  assert.equal(s.fills, 1);
  assert.equal(s.iris.sold, "250000000");
  assert.equal(s.immediate.net, "99000000");
  assert.equal(s.scheduled.sold, "500000000");
  await paperTick(
    s,
    market(start + 300000, () => 102),
    () => start + 300000,
  );
  assert.equal(s.iris.sold, "1000000000");
  assert.equal(s.scheduled.sold, "1000000000");
});
test("marks unfilled inventory and never invents a fill or mark during an outage", async () => {
  const s = book(),
    at = s.end - 29000;
  await paperTick(
    s,
    market(at, () => 90),
    () => at,
  );
  assert.match(
    scorecard(s, "id"),
    /Iris · 0% filled · 0 USDC net · 1 SOL left · residual 90 USDC/,
  );
  assert.equal(s.immediate.sold, "0");
  assert.equal(s.scheduled.sold, "0");
  const stale = book();
  await paperTick(
    stale,
    market(start - 31000, () => 105),
    () => start,
  );
  await paperTick(
    stale,
    market(stale.end, () => 105),
    () => stale.end,
  );
  assert.match(scorecard(stale, "id"), /residual unpriced/);
  assert.equal(stale.fills, 0);
});
test("rejects invalid size, floor and duration", () => {
  for (const patch of [
    { sol: "NaN" },
    { sol: "1001" },
    { floor: "0" },
    { minutes: 0 },
    { minutes: 1.5 },
  ])
    assert.throws(() => paperOrder({ ...order, ...patch }));
});
