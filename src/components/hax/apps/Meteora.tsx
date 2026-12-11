import { PrivateWork } from "./PrivateWork";
import { PaperDesk } from "./PaperDesk";
import { QuoteDesk } from "./QuoteDesk";
import { TradeDesk } from "./TradeDesk";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { getMeteoraPools, type PoolInfo } from "@/lib/meteora.functions";
import { isSolanaAddress } from "@/lib/meteora";
import { Btn, Field, fmtTime, inputCls } from "../ui";
import type { MessengerDraft } from "./Messenger";
import { getSnap, localIdentity } from "@/lib/hax-store";
import { loadRfqRounds } from "@/lib/rfq-browser";
import { sameHandoff, selectHandoff, type QuoteHandoff } from "@/lib/quote-handoff";
import { TRADE_POOL, SOL_MINT, USDC_MINT } from "@/lib/mainnet-trade";

const usd = (n: number) => n.toLocaleString(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const DEFAULT_RFQ_PREFILL = { pool: TRADE_POOL, inputMint: SOL_MINT, outputMint: USDC_MINT, inputSymbol: "SOL", outputSymbol: "USDC", n: 0 };

export function Meteora({ onDraft }: { onDraft: (d: MessengerDraft) => void }) {
  const [handoff, setHandoff] = useState<QuoteHandoff | null>(null);
  const validateHandoff = (h: QuoteHandoff) => {
    const round = loadRfqRounds(localStorage).find(r => r.id === h.roundId);
    if (!round) throw Error("Original quote round missing. Select a new offer.");
    const snap = getSnap();
    const current = selectHandoff(round, { sender: localIdentity(h.senderId), sent: snap.sent, relayRecords: Object.values(snap.relay?.state.records ?? {}), now: Date.now() }, h.requestId, h.senderId);
    if (!sameHandoff(h, current)) throw Error("Source quote changed. Select a new offer.");
  };
  const fetchPools = useServerFn(getMeteoraPools);
  const [addr, setAddr] = useState("");
  const [lookup, setLookup] = useState<string | null>(null);
  const [addrErr, setAddrErr] = useState("");
  const q = useQuery({
    queryKey: ["meteora", lookup ?? "top"],
    queryFn: () => fetchPools({ data: lookup ? { address: lookup } : {} }),
    staleTime: 60_000,
  });

  const pools: PoolInfo[] = q.data?.pools ?? [];
  return (
    <div className="space-y-3 text-[12px] text-hax-bone">
      <TradeDesk handoff={handoff} validateHandoff={validateHandoff} clearHandoff={() => setHandoff(null)} />
      <PaperDesk />
      <PrivateWork />
      <QuoteDesk prefill={DEFAULT_RFQ_PREFILL} onHandoff={h => { validateHandoff(h); setHandoff(h); }} onRequesterChange={id => setHandoff(h => h && h.senderId !== id ? null : h)} />
      <p className="text-hax-bone-dim">The pool browser below shows read-only Meteora data. Drafted agent requests do not execute trades. Funded swaps use the wallet approval desk above.</p>
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <Field label="Look up pool by address" error={addrErr}>
            <input className={inputCls} value={addr} onChange={(e) => setAddr(e.target.value)} spellCheck={false} placeholder="Base58 pool address" />
          </Field>
        </div>
        <Btn onClick={() => { if (!isSolanaAddress(addr)) { setAddrErr("Not a valid Solana address (base58, 32 bytes)."); return; } setAddrErr(""); setLookup(addr.trim()); }}>Look up</Btn>
        {lookup && <Btn onClick={() => { setLookup(null); setAddr(""); }}>Top pools</Btn>}
        <Btn onClick={() => q.refetch()} disabled={q.isFetching}>{q.isFetching ? "Fetching…" : "Refresh"}</Btn>
      </div>
      <div className="text-[11px]" role="status">
        {q.isPending ? <span className="text-hax-bone-dim">Fetching live pool data…</span>
          : q.isError ? <span className="text-hax-red">Could not load pool data. Try Refresh.</span>
          : q.data?.error ? <span className="text-hax-red">{q.data.error}</span>
          : <span className="text-hax-ok">Live · fetched {fmtTime(q.data?.fetchedAt ?? 0)}{Date.now() - (q.data?.fetchedAt ?? 0) > 120_000 ? " (stale — refresh)" : ""}</span>}
      </div>
      {pools.length > 0 && (
        <ul className="space-y-1">
          {pools.map((p) => (
            <li key={p.address} className="bevel-in grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 bg-hax-black p-2">
              <div className="min-w-0">
                <div className="text-hax-lavender">{p.name}</div>
                <div className="truncate text-[10px] text-hax-bone-dim">{p.address}</div>
                <div className="text-[11px]">price {p.price.toPrecision(6)} {p.tokenY}/{p.tokenX} · TVL {usd(p.tvl)}{p.feePct ? ` · base fee ${p.feePct}%` : ""}</div>
              </div>
              <div className="flex flex-col gap-1">
                <Btn onClick={() => onDraft({ pool: p.address, poolName: p.name, token: p.tokenX, kind: "quote_request" })}>Request quote</Btn>
                <Btn onClick={() => onDraft({ pool: p.address, poolName: p.name, kind: "range_proposal" })}>Propose range</Btn>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
