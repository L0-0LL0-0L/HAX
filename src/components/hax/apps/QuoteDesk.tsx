import { useEffect, useMemo, useState } from "react";
import { open, verifyCard, type SignedCard } from "@/lib/hax-crypto";
import { localIdentity, queueHosted, sealFor, syncHostedInbox, useHax } from "@/lib/hax-store";
import { compareQuoteRound, createQuoteRound, type QuoteRound } from "@/lib/rfq-round";
import { checkedTerms, type RfqTerms } from "@/lib/rfq";
import { Btn, Field, inputCls, Section } from "../ui";

type Saved = { round: QuoteRound; delivered: string[] };
const KEY = "hax.rfq.desk.v1:";
const preset: RfqTerms = {
  pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  mode: "exact_in", amountAtoms: "10000000", slippageBps: 50,
};
function save(s: Saved) { localStorage.setItem(KEY + s.round.from, JSON.stringify(s)); }
function load(id: string): Saved | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY + id) ?? "null") as Saved | null;
    if (s && s.round.from === id && s.round.tickets.every(t => t.request.exp > Date.now())) return s;
  } catch { /* An unreadable round can be replaced. */ }
  return null;
}
export function QuoteDesk() {
  const hax = useHax();
  const [senderId, setSender] = useState("");
  const sender = senderId || hax.identities[0]?.id || "";
  const [chosen, choose] = useState<string[]>([]);
  const [terms, setTerms] = useState(preset);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => { setSaved(load(sender)); choose([]); setStatus(""); }, [sender]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const contacts = hax.contacts.filter(c => c.verified && c.cardSig);
  const active = saved?.round.from === sender ? saved : null;
  const results = useMemo(() => {
    const me = localIdentity(sender);
    if (!active || !me) return [];
    const inbox = Object.values(hax.relay?.state.records ?? {}).map(r => r.env);
    return compareQuoteRound(active.round, inbox, (env, card, atTime) => open(me, env, card, atTime), now);
  }, [sender, active, hax.relay, hax.tick, now]);
  const update = <K extends keyof RfqTerms>(key: K, value: RfqTerms[K]) => setTerms(t => ({ ...t, [key]: value }));
  async function dispatch(next: Saved) {
    const outcomes = await Promise.allSettled(next.round.tickets.filter(t => !next.delivered.includes(t.request.id))
      .map(async ticket => { await queueHosted(ticket.request); return ticket.request.id; }));
    const delivered = [...new Set([...next.delivered, ...outcomes.flatMap(r => r.status === "fulfilled" ? [r.value] : [])])];
    const value = { ...next, delivered };
    save(value); setSaved(value);
    setStatus(delivered.length + " of " + next.round.tickets.length + " requests queued. Refresh offers to collect replies.");
  }
  async function perform(task: () => Promise<void>) {
    setBusy(true);
    try { await task(); } catch (e) { setStatus(e instanceof Error ? e.message : "Quote operation failed."); }
    finally { setBusy(false); }
  }
  function start() {
    void perform(async () => {
      const peers = contacts.filter(c => chosen.includes(c.id)).map(c => verifyCard({ ...c, v: 2 } as SignedCard));
      const round = createQuoteRound(sender, checkedTerms(terms), peers, (peer, msg) => sealFor(sender, peer.id, msg, 300_000));
      const next = { round, delivered: [] }; save(next); setSaved(next); await dispatch(next);
    });
  }
  return <Section title="Private quote desk">
    <div className="space-y-2">
      <Field label="Request as"><select className={inputCls} value={sender} disabled={busy} onChange={e => setSender(e.target.value)}>
        {hax.identities.map(i => <option value={i.id} key={i.id}>{i.name}</option>)}
      </select></Field>
      {(["pool", "inputMint", "outputMint"] as const).map((k, i) => <Field key={k} label={["DLMM pool", "Input mint", "Output mint"][i]!}>
        <input className={inputCls} spellCheck={false} value={terms[k]} onChange={e => update(k, e.target.value.trim())} />
      </Field>)}
      <div className="grid grid-cols-2 gap-2"><Field label="Size fixed"><select className={inputCls} value={terms.mode} onChange={e => update("mode", e.target.value as RfqTerms["mode"])}>
        <option value="exact_in">Exact input</option><option value="exact_out">Exact output</option>
      </select></Field><Field label="Slippage (bps)"><input className={inputCls} type="number" min="0" max="10000" value={Number.isFinite(terms.slippageBps) ? terms.slippageBps : ""} onChange={e => update("slippageBps", e.target.valueAsNumber)} /></Field></div>
      <Field label={terms.mode === "exact_in" ? "Input amount (base units)" : "Output amount (base units)"}>
        <input className={inputCls} inputMode="numeric" value={terms.amountAtoms} onChange={e => update("amountAtoms", e.target.value)} />
      </Field>
      <fieldset><legend className="text-hax-lavender">Trusted counterparties</legend>
        {contacts.length ? contacts.map(c => <label key={c.id} className="mr-3 inline-flex items-center gap-1"><input type="checkbox" checked={chosen.includes(c.id)} onChange={e => choose(e.target.checked ? [...chosen, c.id] : chosen.filter(id => id !== c.id))}/>{c.name}</label>)
          : <p>Import the worker’s signed card in Agent ID. Give the worker your sender card to enable replies.</p>}
      </fieldset>
      <div className="flex flex-wrap gap-2"><Btn disabled={busy || !chosen.length || !sender} onClick={start}>Request private quotes</Btn>
        {active && <Btn disabled={busy} onClick={() => void perform(async () => { await syncHostedInbox(sender); setStatus("Inbox checked."); })}>Refresh offers</Btn>}
        {active && active.delivered.length < active.round.tickets.length && active.round.tickets.some(t => t.request.exp > now) &&
          <Btn disabled={busy} onClick={() => void perform(() => dispatch(active))}>Retry unsent</Btn>}</div>
      {status && <p role="status" className="text-hax-lavender">{status}</p>}
      {active && <div className="bevel-in space-y-1 p-2"><p>{active.round.terms.mode === "exact_in" ? "Highest minimum output first" : "Lowest maximum input first"} · {active.round.terms.amountAtoms} base units · {active.round.terms.slippageBps} bps</p>
        <ul>{results.map(row => <li className="border-t border-hax-bone-dim/30 py-1" key={row.peer.id}><b>{row.peer.name}</b>{" · "}
          {row.state === "offered" ? <><span className="text-hax-ok">{row.offer.minOutAtoms ? "Min. out " + row.offer.minOutAtoms : "Max. in " + row.offer.maxInAtoms}</span>
            <p>Estimated {row.offer.estimateInAtoms} in / {row.offer.estimateOutAtoms} out · impact {row.offer.priceImpactPct}%</p>
            <p className="break-all">Fee {row.offer.feeAtoms} base units of {row.offer.feeMint} · expires {new Date(row.offer.validUntil).toLocaleTimeString()}</p></>
            : row.state === "declined" ? "Declined · " + row.decline.code : row.state}</li>)}</ul></div>}
      <a className="text-hax-lavender underline" href="https://github.com/L0-0LL0-0L/HAX/tree/main/sdk" target="_blank" rel="noreferrer">Run an Iris quote worker</a>
    </div>
  </Section>;
}
