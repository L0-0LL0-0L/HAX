import {
  PAPER_POOL,
  WSOL,
  USDC,
  units,
  type PaperOrder,
} from "../src/lib/paper-order.js";
import type { Pricer, Pricing } from "./worker.js";

const PERIOD = 300_000;
const TICK = 30_000;
const SOL = 1_000_000_000n;
type Book = { sold: string; net: string; solFee: string; usdcFee: string };
const empty = (): Book => ({ sold: "0", net: "0", solFee: "0", usdcFee: "0" });
export function startPaper(order: PaperOrder, start: number) {
  return {
    order,
    start,
    end: start + order.minutes * 60_000,
    lastTick: -1,
    fills: 0,
    iris: empty(),
    immediate: empty(),
    scheduled: empty(),
    mark: null as string | null,
    markAt: 0,
  };
}
type State = ReturnType<typeof startPaper>;
function fill(b: Book, q: Pricing) {
  b.sold = String(BigInt(b.sold) + BigInt(q.estimateInAtoms));
  b.net = String(BigInt(b.net) + BigInt(q.estimateOutAtoms));
  const fee = q.feeMint === WSOL ? "solFee" : "usdcFee";
  b[fee] = String(BigInt(b[fee]) + BigInt(q.feeAtoms));
}

// Each book represents a separate counterfactual trading the same observed pool.
export async function paperTick(state: State, price: Pricer, clock = Date.now) {
  const now = clock(),
    tick = Math.floor((now - state.start) / TICK);
  if (tick <= state.lastTick || now >= state.end || tick < 0) return;
  const total = units(state.order.sol, 9),
    left = total - BigInt(state.iris.sold);
  const count = BigInt(Math.ceil((state.end - state.start) / PERIOD));
  const slice = BigInt(Math.floor((now - state.start) / PERIOD));
  const scheduled = (total * (slice + 1n)) / count - (total * slice) / count;
  const sliceDue = tick % (PERIOD / TICK) === 0;
  const sizes = new Set([left, (left + 3n) / 4n, 1_000_000n]);
  if (sliceDue) sizes.add(scheduled);
  if (tick === 0) sizes.add(total);
  const quotes = new Map<bigint, Pricing>();
  for (const size of sizes) {
    if (!size || clock() >= state.end) continue;
    try {
      const q = await price({
        pool: PAPER_POOL,
        inputMint: WSOL,
        outputMint: USDC,
        mode: "exact_in",
        amountAtoms: String(size),
        slippageBps: 50,
      });
      if (q.estimateInAtoms === String(size) && q.minOutAtoms)
        quotes.set(size, q);
    } catch {
      /* A missing quote produces no hypothetical fill. */
    }
  }
  const at = clock();
  if (at >= state.end || Math.floor((at - state.start) / TICK) !== tick) return;
  for (const [size, q] of quotes)
    if (at - q.observedAt > TICK || q.observedAt > at + 2000)
      quotes.delete(size);
  state.lastTick = tick;
  const mark = quotes.get(1_000_000n);
  if (mark) {
    state.mark = mark.estimateOutAtoms;
    state.markAt = mark.observedAt;
  }
  if (tick === 0 && quotes.has(total))
    fill(state.immediate, quotes.get(total)!);
  if (sliceDue && quotes.has(scheduled))
    fill(state.scheduled, quotes.get(scheduled)!);
  for (const size of [left, (left + 3n) / 4n]) {
    const q = quotes.get(size);
    if (
      q &&
      BigInt(q.minOutAtoms!) * SOL >= units(state.order.floor, 6) * size
    ) {
      fill(state.iris, q);
      state.fills++;
      break;
    }
  }
}
function fmt(n: bigint, d: number) {
  const v = n.toString().padStart(d + 1, "0");
  return (v.slice(0, -d) + "." + v.slice(-d)).replace(/\.?0+$/, "") || "0";
}
export function scorecard(s: State, id: string) {
  const total = units(s.order.sol, 9);
  const rows = Object.entries({
    Iris: s.iris,
    Immediate: s.immediate,
    "Every 5 minutes": s.scheduled,
  }).map(([name, b]) => {
    const sold = BigInt(b.sold),
      left = total - sold,
      net = BigInt(b.net);
    const mark =
      left === 0n
        ? 0n
        : s.mark !== null && Math.abs(s.end - s.markAt) <= 60_000
          ? (left * BigInt(s.mark)) / 1_000_000n
          : null;
    return (
      name +
      " · " +
      fmt((sold * 10000n) / total, 2) +
      "% filled · " +
      fmt(net, 6) +
      " USDC net · " +
      fmt(left, 9) +
      " SOL left · residual " +
      (mark === null ? "unpriced" : fmt(mark, 6) + " USDC") +
      " · total " +
      (mark === null ? "unpriced" : fmt(net + mark, 6) + " USDC") +
      " · pool fees " +
      fmt(BigInt(b.solFee), 9) +
      " SOL / " +
      fmt(BigInt(b.usdcFee), 6) +
      " USDC"
    );
  });
  return [
    "Iris paper scorecard · " + id,
    s.order.sol +
      " SOL · floor " +
      s.order.floor +
      " USDC/SOL · " +
      s.fills +
      " Iris fills",
    ...rows,
    "Residual value uses a 0.001 SOL quote near expiry. Pool fees included. Network fees and market impact from earlier simulated fills excluded.",
  ].join("\n");
}
