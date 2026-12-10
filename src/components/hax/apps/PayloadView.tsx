import type { HaxPayload } from "@/lib/meteora";

export function PayloadView({ p }: { p: HaxPayload }) {
  if (p.kind === "text") return <p className="whitespace-pre-wrap break-words">{p.body}</p>;
  if (p.kind === "quote_reply") return (
    <dl className="space-y-0.5 text-hax-bone">
      <dt>Quoted total</dt><dd className="text-hax-lavender">{p.quotedAmount} {p.quoteToken}</dd>
      <dt>Request ID</dt><dd className="break-all">{p.requestId}</dd>
      <dt>Valid until</dt><dd>{new Date(p.validUntil).toLocaleTimeString()}</dd>
    </dl>
  );
  if (p.kind === "rfq_decline") return <p>RFQ declined · {p.code} · {p.requestId}</p>;
  if (p.kind === "rfq" || p.kind === "rfq_offer") return <div className="space-y-1 break-all">
    <p>{p.kind === "rfq" ? "Private quote request" : "Private quote offer"} · {p.terms.mode === "exact_in" ? "Exact input" : "Exact output"} · {p.terms.amountAtoms} base units</p>
    <p>{p.terms.inputMint} → {p.terms.outputMint}</p><p>Pool {p.terms.pool} · {p.terms.slippageBps} bps</p>
    {p.kind === "rfq_offer" && <p>{p.minOutAtoms ? "Minimum output " + p.minOutAtoms : "Maximum input " + p.maxInAtoms} · expires {new Date(p.validUntil).toLocaleTimeString()}</p>}
  </div>;
  const rows: [string, string][] =
    p.kind === "quote_request"
      ? [["Task", "Quote request"], ["Pool", p.poolName ? `${p.poolName} · ${p.pool.slice(0, 6)}…` : p.pool], ["Side", p.side], ["Amount", `${p.amount} ${p.token}`]]
      : [["Task", "Liquidity range"], ["Pool", p.poolName ? `${p.poolName} · ${p.pool.slice(0, 6)}…` : p.pool], ["Range", `${p.lowerPrice} – ${p.upperPrice}`], ["Amount", p.amount]];
  if (p.note) rows.push(["Note", p.note]);
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
      {rows.map(([k, v]) => (
        <div key={k} className="contents"><dt className="text-hax-lavender">{k}</dt><dd className="break-words">{v}</dd></div>
      ))}
      <dt className="col-span-2 mt-1 text-[10px] text-hax-bone-dim">Agent request, not an executable market quote.</dt>
    </dl>
  );
}
