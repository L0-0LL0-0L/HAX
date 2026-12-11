import { useEffect, useMemo, useState } from "react";
import { localIdentity, nameOf, sendSealed, useHax } from "@/lib/hax-store";
import { putMailboxEnvelope, syncHostedInbox } from "@/lib/browser-mailbox";
import {
  RFQ_REQUEST_TTL_MS, evaluateRound, loadRfqRounds, saveRfqRounds, validateRfqTerms,
  type RfqMode, type RfqPeerLeg, type RfqRound, type RfqTerms,
} from "@/lib/rfq-browser";
import { HISTORY_KEY, loadRoutes, loadHistory, recordObservation } from "@/lib/worker-routing";
import { WorkerRouter } from "./WorkerRouter";
import { selectHandoff, type QuoteHandoff } from "@/lib/quote-handoff";
import { Btn, Field, Section, fmtTime, inputCls } from "../ui";

export type RfqPrefill = {
  pool: string;
  poolName?: string;
  inputMint: string;
  outputMint: string;
  inputSymbol?: string;
  outputSymbol?: string;
  n: number;
};

const shortAddr = (s: string) => (s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-4)}` : s);

export function QuoteDesk({ prefill, onHandoff, onRequesterChange }: { prefill: RfqPrefill | null; onHandoff: (h: QuoteHandoff) => void; onRequesterChange: (id:string) => void }) {
  const hax = useHax();
  const verifiedPeers = useMemo(() => hax.contacts.filter((c) => c.verified && c.cardSig), [hax.contacts]);
  const [senderId, setSenderId] = useState("");
  const [selectedPeers, setSelectedPeers] = useState<string[]>([]);
  const [mode, setMode] = useState<RfqMode>("exact_in");
  const [pool, setPool] = useState("");
  const [poolName, setPoolName] = useState("");
  const [inputMint, setInputMint] = useState("");
  const [outputMint, setOutputMint] = useState("");
  const [inputSymbol, setInputSymbol] = useState("");
  const [outputSymbol, setOutputSymbol] = useState("");
  const [amountAtoms, setAmountAtoms] = useState("");
  const [slippageBps, setSlippageBps] = useState("50");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [sendNote, setSendNote] = useState("");
  const [rounds, setRounds] = useState<RfqRound[]>([]);
  const [activeRoundId, setActiveRoundId] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncNote, setSyncNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (hax.identities.length > 0 && !senderId) setSenderId(hax.identities[0]!.id);
  }, [hax.identities, senderId]);

  useEffect(() => { onRequesterChange(senderId); },[senderId]);

  useEffect(() => {
    const saved = loadRfqRounds(localStorage);
    setRounds(saved);
    if (saved[0]) setActiveRoundId(saved[0].id);
  }, []);

  useEffect(() => {
    if (!prefill) return;
    setPool(prefill.pool);
    setPoolName(prefill.poolName ?? "");
    setInputMint(prefill.inputMint);
    setOutputMint(prefill.outputMint);
    setInputSymbol(prefill.inputSymbol ?? "");
    setOutputSymbol(prefill.outputSymbol ?? "");
    setErrors({});
  }, [prefill]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const relayRecords = useMemo(() => Object.values(hax.relay?.state.records ?? {}), [hax.relay, hax.tick]);
  const activeRound = useMemo(() => rounds.find((r) => r.id === activeRoundId) ?? rounds[0] ?? null, [rounds, activeRoundId]);
  const evaluation = useMemo(() => {
    if (!activeRound) return null;
    return evaluateRound(activeRound, {
      sender: localIdentity(activeRound.senderId),
      sent: hax.sent,
      relayRecords,
      now,
    });
  }, [activeRound, hax.sent, relayRecords, now]);

  useEffect(()=>{
    if(!activeRound||!evaluation||activeRound.routeOwned||loadRoutes(localStorage).some(r=>r.round.id===activeRound.id))return;
    let history=loadHistory(localStorage);
    for(const p of evaluation.peers){if(p.leg.deliveryStatus==="pending")continue;history=recordObservation(history,{requester:activeRound.senderId,worker:p.leg.peerId,requestId:p.leg.requestId,attemptedAt:p.leg.sentAt,outcome:p.state==="offered"?"reply":p.state==="declined"?"decline":now-p.leg.sentAt>=15000?"timeout":"attempt",...(p.offer&&p.state==="offered"?{observedAt:p.offer.observedAt,...(p.responseAt!==undefined?{latencyMs:Math.max(0,p.responseAt-p.leg.sentAt)}:{})}:{})});}
    localStorage.setItem(HISTORY_KEY,JSON.stringify(history));
  },[activeRound,evaluation,now]);
  if (hax.error) return <p role="alert" className="text-hax-red">{hax.error}</p>;
  if (!hax.ready) return <p className="text-hax-bone-dim">Loading libcrux ML-KEM and local keys…</p>;

  const togglePeer = (id: string) =>
    setSelectedPeers((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const persistRounds = (next: RfqRound[]) => {
    setRounds(next);
    saveRfqRounds(localStorage, next);
  };

  const mergeRound = (round: RfqRound) => {
    setRounds(current => { const next=[round,...current.filter(r=>r.id!==round.id)].slice(0,20);saveRfqRounds(localStorage,next);return next; });
  };

  const sendRfq = async () => {
    setSendNote("");
    const bpsNum = /^\d+$/.test(slippageBps.trim()) ? Number(slippageBps.trim()) : NaN;
    const terms: RfqTerms = {
      pool: pool.trim(),
      inputMint: inputMint.trim(),
      outputMint: outputMint.trim(),
      mode,
      amountAtoms: amountAtoms.trim(),
      slippageBps: bpsNum,
    };
    const e = validateRfqTerms(terms);
    if (!senderId || !localIdentity(senderId)) e["sender"] = "Select a local sender.";
    const targets = verifiedPeers.filter((c) => selectedPeers.includes(c.id));
    if (targets.length === 0) e["peers"] = "Select at least one verified contact.";
    setErrors(e);
    if (Object.keys(e).length > 0) return;

    setSending(true);
    const legs: RfqPeerLeg[] = [];
    for (const peer of targets) {
      try {
        const { env } = sendSealed(senderId, peer.id, { kind: "rfq", terms }, RFQ_REQUEST_TTL_MS);
        legs.push({
          peerId: peer.id,
          peerName: peer.name,
          peerSig: peer.sig,
          requestId: env.id,
          requestExp: env.exp,
          sentAt: env.ts,
          deliveryStatus: "pending",
          envelope: env,
        });
      } catch (err) {
        setSendNote(err instanceof Error ? err.message : "Failed to seal RFQ.");
      }
    }
    if (legs.length === 0) {
      setSending(false);
      return;
    }

    let round: RfqRound = {
      id: legs[0]!.requestId.slice(0, 12) + "-" + Date.now().toString(36),
      createdAt: Date.now(),
      senderId,
      terms,
      ...(poolName ? { poolName } : {}),
      ...(inputSymbol ? { inputSymbol } : {}),
      ...(outputSymbol ? { outputSymbol } : {}),
      peers: legs,
    };
    // Persist round and all original signed ciphertexts BEFORE the first network deposit.
    mergeRound(round);
    setActiveRoundId(round.id);
    setNow(Date.now());

    for (const leg of legs) {
      const res = await putMailboxEnvelope(leg.envelope!);
      round = {
        ...round,
        peers: round.peers.map((p) =>
          p.requestId !== leg.requestId
            ? p
            : {
                ...p,
                deliveryStatus: res.ok ? (res.result === "accepted" ? "queued" : "duplicate") : "failed",
                ...(res.ok ? {} : { deliveryError: res.error }),
              },
        ),
      };
      mergeRound(round);
    }
    setSending(false);
    setNow(Date.now());
    const failed = round.peers.filter((l) => l.deliveryStatus === "failed" || l.deliveryStatus === "pending").length;
    setSendNote(failed ? `Sent ${round.peers.length - failed}/${round.peers.length} sealed RFQs; ${failed} failed (retry below).` : `Sealed and queued ${round.peers.length} private RFQ envelope${round.peers.length === 1 ? "" : "s"}.`);
  };

  const retryLeg = async (round: RfqRound, leg: RfqPeerLeg) => {
    if(round.routeOwned || loadRoutes(localStorage).some(r=>r.round.id===round.id)){setSendNote("Use authorized route retry controls for attempted workers only.");return;}
    const env = leg.envelope ?? hax.relay?.state.records[`${round.senderId}:${leg.requestId}`]?.env;
    if (!env) return;
    const res = await putMailboxEnvelope(env);
    const updated = rounds.map((r) =>
      r.id !== round.id
        ? r
        : {
            ...r,
            peers: r.peers.map((p) =>
              p.requestId !== leg.requestId
                ? p
                : {
                    ...p,
                    deliveryStatus: (res.ok ? (res.result === "accepted" ? "queued" : "duplicate") : "failed") as RfqPeerLeg["deliveryStatus"],
                    ...(res.ok ? {} : { deliveryError: res.error }),
                  },
            ),
          },
    );
    persistRounds(updated);
  };

  const refreshRound = async () => {
    if (!activeRound) return;
    const sender = localIdentity(activeRound.senderId);
    if (!sender) {
      setSyncNote({ ok: false, text: "Origin sender key is not on this device." });
      return;
    }
    setSyncing(true);
    setSyncNote(null);
    try {
    const r = await syncHostedInbox(sender);
    setNow(Date.now());
    setSyncNote({
      ok: r.ok,
      text: r.ok ? `Refreshed ${sender.name}: pulled ${r.pulled}, acked ${r.acked}.` : `Refresh error: ${r.errors.join(" ")}`,
    });
    } catch { setSyncNote({ok:false,text:"Inbox unavailable. Retry refresh; saved requests are retained."}); }
    finally {setSyncing(false);}
  };

  return (
    <div className="space-y-2.5 text-[12px] text-hax-bone">
      <p className="text-[11px] text-hax-bone-dim">
        Private RFQ desk: seals one HAX/1 envelope per pinned contact via <code>/api/mailbox</code> (5 min TTL). Terms never go to any RPC and no transactions are executed.
      </p>
      <WorkerRouter senderId={senderId} terms={{ pool: pool.trim(), inputMint: inputMint.trim(), outputMint: outputMint.trim(), mode, amountAtoms: amountAtoms.trim(), slippageBps: Number(slippageBps) }} onRound={round => { mergeRound(round); setActiveRoundId(round.id); }} />
      <Section title="New private RFQ">
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="Sender (local)" error={errors["sender"]}>
            <select className={inputCls} value={senderId} onChange={(e) => setSenderId(e.target.value)}>
              {hax.identities.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.id.slice(0, 8)}</option>)}
            </select>
          </Field>
          <Field label="Mode">
            <div className="flex gap-1">
              {(["exact_in", "exact_out"] as const).map((m) => (
                <Btn key={m} onClick={() => setMode(m)} className={mode === m ? "bevel-in flex-1 bg-hax-indigo" : "flex-1"}>
                  {m === "exact_in" ? "Exact in" : "Exact out"}
                </Btn>
              ))}
            </div>
          </Field>
          <Field label="Pool address" error={errors["pool"]} {...(poolName ? { hint: `Pool: ${poolName}` } : {})}>
            <input className={inputCls} value={pool} onChange={(e) => { setPool(e.target.value); setPoolName(""); }} placeholder="Base58 Meteora pool" spellCheck={false} />
          </Field>
          <Field label="Slippage (bps)" error={errors["slippageBps"]}>
            <input className={inputCls} inputMode="numeric" value={slippageBps} onChange={(e) => setSlippageBps(e.target.value)} placeholder="50" />
          </Field>
          <Field label={`Input mint${inputSymbol ? ` (${inputSymbol})` : ""}`} error={errors["inputMint"]}>
            <input className={inputCls} value={inputMint} onChange={(e) => { setInputMint(e.target.value); setInputSymbol(""); }} placeholder="Base58 input mint" spellCheck={false} />
          </Field>
          <Field label={`Output mint${outputSymbol ? ` (${outputSymbol})` : ""}`} error={errors["outputMint"]}>
            <input className={inputCls} value={outputMint} onChange={(e) => { setOutputMint(e.target.value); setOutputSymbol(""); }} placeholder="Base58 output mint" spellCheck={false} />
          </Field>
          <Field label="Amount (integer base units)" error={errors["amountAtoms"]} hint="Unsigned integer ≤ u64 (e.g. 1000000000 = 1 SOL)">
            <input className={inputCls} inputMode="numeric" value={amountAtoms} onChange={(e) => setAmountAtoms(e.target.value)} placeholder="1000000000" spellCheck={false} />
          </Field>
          <div className="flex items-end gap-1.5">
            <Btn onClick={() => { setInputMint(outputMint); setOutputMint(inputMint); setInputSymbol(outputSymbol); setOutputSymbol(inputSymbol); }}>
              ⇄ Swap mints
            </Btn>
          </div>
        </div>
        <div className="mt-2">
          <div className="mb-1 text-[11px] uppercase tracking-wider text-hax-lavender">Pinned verified contacts (one sealed envelope each)</div>
          {verifiedPeers.length === 0 ? (
            <p className="text-[11px] text-hax-bone-dim">No verified remote contacts imported. Paste an operator's v2 signed card in Agent ID first.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {verifiedPeers.map((c) => {
                const checked = selectedPeers.includes(c.id);
                return (
                  <label key={c.id} className={`flex cursor-pointer items-center gap-1.5 px-2 py-0.5 text-[11px] ${checked ? "bevel-in bg-hax-indigo-deep" : "bevel-out bg-hax-panel"}`}>
                    <input type="checkbox" checked={checked} onChange={() => togglePeer(c.id)} />
                    <span>{c.name} · {c.id.slice(0, 8)}</span>
                  </label>
                );
              })}
            </div>
          )}
          {errors["peers"] && <p role="alert" className="mt-0.5 text-[11px] text-hax-red">{errors["peers"]}</p>}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Btn onClick={() => void sendRfq()} disabled={sending || verifiedPeers.length === 0} className="bg-hax-indigo">
            {sending ? "Sealing & queuing…" : "Send private RFQ"}
          </Btn>
          {sendNote && <span role="status" className="text-[11px] text-hax-lavender">{sendNote}</span>}
        </div>
      </Section>

      {activeRound && evaluation && (
        <Section title={`Private round · ${activeRound.poolName ?? shortAddr(activeRound.terms.pool)}`}>
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <select aria-label="Recovered RFQ round" className={`${inputCls} w-auto max-w-full flex-1`} value={activeRound.id} onChange={(e) => setActiveRoundId(e.target.value)}>
              {rounds.map((r) => (
                <option key={r.id} value={r.id}>
                  {fmtTime(r.createdAt)} · {nameOf(r.senderId)} · {r.terms.mode} {r.terms.amountAtoms} ({r.peers.length} peer{r.peers.length === 1 ? "" : "s"})
                </option>
              ))}
            </select>
            <Btn onClick={() => void refreshRound()} disabled={syncing}>{syncing ? "Refreshing…" : "Refresh inbox"}</Btn>
            <Btn onClick={() => { persistRounds([]); setActiveRoundId(""); }}>Clear rounds</Btn>
          </div>
          {syncNote && <p role="status" className={`mb-1.5 text-[11px] ${syncNote.ok ? "text-hax-ok" : "text-hax-red"}`}>{syncNote.text}</p>}
          <div className="mb-2 text-[11px] text-hax-bone-dim">
            {activeRound.terms.mode} · {activeRound.terms.amountAtoms} atoms · {activeRound.terms.slippageBps} bps · {shortAddr(activeRound.terms.inputMint)} → {shortAddr(activeRound.terms.outputMint)}
            {evaluation.expired && <span className="ml-1 text-hax-red">(round expired)</span>}
          </div>
          <ul className="mb-2 space-y-1">
            {evaluation.peers.map((pe) => (
              <li key={pe.leg.requestId} className="flex flex-wrap items-center justify-between gap-1 bg-hax-black px-2 py-1 text-[11px]">
                <span>
                  <b className="text-hax-lavender">{pe.leg.peerName}</b> · req {pe.leg.requestId.slice(0, 8)} ·{" "}
                  <span className={pe.leg.deliveryStatus === "failed" || pe.leg.deliveryStatus === "pending" ? "text-hax-red" : "text-hax-bone-dim"}>{pe.leg.deliveryStatus}</span>
                </span>
                <span className={pe.state === "offered" ? "text-hax-ok" : pe.state === "awaiting" ? "text-hax-bone-dim" : "text-hax-red"}>
                  {pe.state === "offered"
                    ? `fresh offer (${Math.ceil((pe.expiresInMs ?? 0) / 1000)}s left)`
                    : pe.state === "declined"
                      ? `declined: ${pe.reason}`
                      : pe.state === "awaiting"
                        ? `awaiting (${Math.max(0, Math.ceil((pe.leg.requestExp - now) / 1000))}s)`
                        : pe.reason ?? pe.state}
                </span>
                {!activeRound.routeOwned && !loadRoutes(localStorage).some(r=>r.round.id===activeRound.id) && (pe.leg.deliveryStatus === "failed" || pe.leg.deliveryStatus === "pending") && (
                  <Btn onClick={() => void retryLeg(activeRound, pe.leg)}>Retry</Btn>
                )}
              </li>
            ))}
          </ul>
          <div className="text-[11px] uppercase tracking-wider text-hax-lavender">
            Ranked fresh offers ({activeRound.terms.mode === "exact_in" ? "highest minOut" : "lowest maxIn"})
          </div>
          {evaluation.ranked.length === 0 ? (
            <p className="mt-1 text-[11px] text-hax-bone-dim">No validated fresh offers yet. Click Refresh inbox to check for sealed replies.</p>
          ) : (
            <ol className="mt-1 space-y-1">
              {evaluation.ranked.map((ro) => (
                <li key={ro.leg.requestId} className="bevel-in bg-hax-black p-1.5 text-[11px]">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span>
                      <b className="text-hax-ok">#{ro.rank}</b> <b className="text-hax-lavender">{ro.leg.peerName}</b> ·{" "}
                      {activeRound.terms.mode === "exact_in"
                        ? <>minOut <b className="text-hax-bone">{ro.offer.minOutAtoms}</b></>
                        : <>maxIn <b className="text-hax-bone">{ro.offer.maxInAtoms}</b></>}
                    </span>
                    <span className="text-hax-ok">{Math.ceil(ro.expiresInMs / 1000)}s fresh</span>
                  </div>
                  <Btn onClick={() => { try { onHandoff(selectHandoff(activeRound, {sender: localIdentity(activeRound.senderId), sent: hax.sent, relayRecords, now: Date.now()}, ro.leg.requestId, senderId)); setSendNote("Selected reference sent locally to the wallet approval desk. Prepare a fresh simulation; no wallet call was made."); } catch(e) { setSendNote(e instanceof Error ? e.message : "Handoff rejected."); } }}>Use as trade reference</Btn>
                  <div className="text-hax-bone-dim">
                    estIn {ro.offer.estimateInAtoms} · estOut {ro.offer.estimateOutAtoms} · fee {ro.offer.feeAtoms} ({shortAddr(ro.offer.feeMint)}) · impact {ro.offer.priceImpactPct}%
                  </div>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-1.5 text-[10px] text-hax-bone-dim">Indicative private agent offers only — no transactions are signed or executed.</p>
        </Section>
      )}
    </div>
  );
}
