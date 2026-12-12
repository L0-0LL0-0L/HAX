import { createRequire } from "node:module";
import { Connection, PublicKey, type FetchFn } from "@solana/web3.js";
import type { BinArrayAccount } from "@meteora-ag/dlmm";
import BN from "bn.js";
import type { RfqTerms } from "../src/lib/rfq.js";
import { QuoteDeclined, type Pricer } from "./worker.js";

type DlmmClass = typeof import("@meteora-ag/dlmm").default;
type DlmmPool = InstanceType<DlmmClass>;
// The CommonJS entry exports the DLMM class and named helpers together.
const dlmm = createRequire(import.meta.url)("@meteora-ag/dlmm") as DlmmClass & typeof import("@meteora-ag/dlmm");
const PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const SPL_TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const MAX_SNAPSHOT_AGE = 30_000;
type Snapshot = { pool: DlmmPool; bins: BinArrayAccount[]; swapForY: boolean; observedAt: number; slot:number };
type Account = { owner: string; data: [string, string]; executable: boolean; lamports: number; rentEpoch: number } | null;
type RpcRequest = { id: string | number; method: string; params: unknown[] };

function readKeys(rpc: RpcRequest): string[] {
  const keys = rpc.method === "getMultipleAccounts" ? rpc.params[0] : rpc.method === "getAccountInfo" ? [rpc.params[0]] : null;
  if (!Array.isArray(keys) || keys.some(k => typeof k !== "string")) throw new Error("Unsupported RPC account read.");
  return keys;
}
function direction(pool: DlmmPool, terms: RfqTerms): boolean {
  const x = pool.lbPair.tokenXMint.toBase58(), y = pool.lbPair.tokenYMint.toBase58();
  if (terms.inputMint === x && terms.outputMint === y) return true;
  if (terms.inputMint === y && terms.outputMint === x) return false;
  throw new QuoteDeclined("unsupported");
}

async function snapshot(endpoint: string, terms: RfqTerms, send: typeof fetch): Promise<Snapshot> {
  const poolKey = new PublicKey(terms.pool);
  const addresses = new Set<string>();
  async function remote(body: string) {
    const response = await send(endpoint, { method: "POST", headers: { "content-type": "application/json" },
      body, redirect: "error", signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new QuoteDeclined("unavailable");
    return response;
  }
  const connect = (fetcher: FetchFn) => new Connection(endpoint, { commitment: "confirmed", disableRetryOnRateLimit: true, fetch: fetcher });
  const discovery = connect(async (_url, init) => {
    const body = String(init?.body);
    for (const key of readKeys(JSON.parse(body) as RpcRequest)) addresses.add(key);
    return remote(body);
  });
  const initial = await dlmm.create(discovery, poolKey);
  await initial.getBinArrayForSwap(direction(initial, terms), 4);
  const keys = [...addresses];
  if (!keys.length || keys.length > 100) throw new QuoteDeclined("unsupported");
  const batch = await remote(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts",
    params: [keys, { encoding: "base64", commitment: "confirmed" }] }));
  const data = (await batch.json())?.result;
  if (!data || !Number.isSafeInteger(data.context?.slot) || !Array.isArray(data.value) || data.value.length !== keys.length) throw new QuoteDeclined("unavailable");
  const accounts = new Map<string, Account>(keys.map((k, i) => [k, data.value[i]]));
  if (accounts.get(terms.pool)?.owner !== PROGRAM) throw new QuoteDeclined("unsupported");

  // Replay all SDK reads from one confirmed bank, including its clock and bin arrays.
  const frozen = connect(async (_url, init) => {
    const rpc = JSON.parse(String(init?.body)) as RpcRequest;
    const values = readKeys(rpc).map(key => {
      if (!accounts.has(key)) throw new QuoteDeclined("stale");
      return accounts.get(key);
    });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {
      context: data.context, value: rpc.method === "getAccountInfo" ? values[0] : values } }));
  });
  const pool = await dlmm.create(frozen, poolKey);
  const swapForY = direction(pool, terms);
  const bins = await pool.getBinArrayForSwap(swapForY, 4);
  if (pool.tokenX.owner.toBase58() !== SPL_TOKEN || pool.tokenY.owner.toBase58() !== SPL_TOKEN ||
      pool.isSwapDisabled(PublicKey.default)) throw new QuoteDeclined("unsupported");
  return { pool, bins, swapForY, observedAt: pool.clock.unixTimestamp.toNumber() * 1000,slot:data.context.slot };
}

export function meteoraPricer(rpcUrl = "https://api.mainnet-beta.solana.com", send: typeof fetch = fetch): Pricer {
  const url = new URL(rpcUrl);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) throw new Error("Use an HTTPS Solana RPC endpoint.");
  const cache = new Map<string, Snapshot>();
  return async terms => {
    const key = [terms.pool, terms.inputMint, terms.outputMint].join("/");
    for (const [id, state] of cache) if (Date.now() - state.observedAt > 8_000) cache.delete(id);
    const state = cache.get(key) ?? await snapshot(url.href, terms, send);
    const { pool, bins, swapForY, observedAt } = state;
    const age = Date.now() - observedAt;
    if (age < -2000 || age > MAX_SNAPSHOT_AGE) throw new QuoteDeclined("stale");
    cache.set(key, state);
    const size = new BN(terms.amountAtoms), bps = new BN(terms.slippageBps);
    const feeMint = dlmm.getFeeMode(pool.lbPair, swapForY).feeOnInput ? terms.inputMint : terms.outputMint;
    try {
      if (terms.mode === "exact_in") {
        const q = pool.swapQuote(size, swapForY, bps, bins, false);
        if (!q.consumedInAmount.eq(size) || q.minOutAmount.isZero()) throw new QuoteDeclined("liquidity");
        return { estimateInAtoms: size.toString(), estimateOutAtoms: q.outAmount.toString(), minOutAtoms: q.minOutAmount.toString(),
          feeAtoms: q.fee.add(q.protocolFee).toString(), feeMint, priceImpactPct: q.priceImpact.toFixed(10), observedAt, snapshotSlot: state.slot };
      }
      const q = pool.swapQuoteExactOut(size, swapForY, bps, bins);
      if (!q.outAmount.eq(size) || q.inAmount.isZero()) throw new QuoteDeclined("liquidity");
      return { estimateInAtoms: q.inAmount.toString(), estimateOutAtoms: size.toString(), maxInAtoms: q.maxInAmount.toString(),
        feeAtoms: q.fee.add(q.protocolFee).toString(), feeMint, priceImpactPct: q.priceImpact.toFixed(10), observedAt, snapshotSlot: state.slot };
    } catch (error) {
      if (error instanceof Error && error.name === "SWAP_QUOTE_INSUFFICIENT_LIQUIDITY") throw new QuoteDeclined("liquidity");
      throw error;
    }
  };
}
