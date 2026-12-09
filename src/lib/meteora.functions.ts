import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

export type PoolInfo = {
  address: string;
  name: string;
  tokenX: string;
  tokenY: string;
  price: number;
  tvl: number;
  feePct: number;
};
export type PoolResult = { pools: PoolInfo[]; fetchedAt: number; error?: string };

const API = "https://dlmm.datapi.meteora.ag/pools";

type Raw = {
  address: string;
  name: string;
  token_x?: { symbol?: string };
  token_y?: { symbol?: string };
  current_price?: number;
  tvl?: number;
  pool_config?: { base_fee_pct?: number };
};
const map = (r: Raw): PoolInfo => ({
  address: r.address,
  name: r.name,
  tokenX: r.token_x?.symbol ?? "?",
  tokenY: r.token_y?.symbol ?? "?",
  price: Number(r.current_price ?? 0),
  tvl: Number(r.tvl ?? 0),
  feePct: Number(r.pool_config?.base_fee_pct ?? 0),
});

export const getMeteoraPools = createServerFn({ method: "GET" })
  .inputValidator((d) => z.object({ address: z.string().max(64).optional() }).parse(d))
  .handler(async ({ data }): Promise<PoolResult> => {
    const fetchedAt = Date.now();
    try {
      const url = data.address ? `${API}/${encodeURIComponent(data.address)}` : `${API}?page_size=8`;
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (res.status === 404) return { pools: [], fetchedAt, error: "No Meteora DLMM pool at that address." };
      if (!res.ok) return { pools: [], fetchedAt, error: `Meteora data API answered ${res.status}.` };
      const json = (await res.json()) as { data?: Raw[] } & Raw;
      const rows = data.address ? [json as Raw] : (json.data ?? []);
      return { pools: rows.filter((r) => r && r.address).map(map), fetchedAt };
    } catch (e) {
      console.error("meteora fetch failed", e);
      return { pools: [], fetchedAt, error: "Could not reach Meteora's data API." };
    }
  });
