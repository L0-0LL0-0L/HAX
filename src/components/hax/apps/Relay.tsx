import { useState } from "react";
import { clearRelay, nameOf, queueHosted, submitToRelay, useHax } from "@/lib/hax-store";
import { HostedInbox } from "./HostedInbox";
import { parseEnvelope } from "@/lib/hax-crypto";
import { canSendTo, sendOverLink } from "@/lib/hax-link";
import { Btn, Code, CopyBtn, Section, fmtTime, inputCls } from "../ui";

export function RelayInspector() {
  const hax = useHax();
  const [paste, setPaste] = useState("");
  const [msg, setMsg] = useState("");
  const relay = hax.relay;
  if (!relay) return <p className="text-[12px] text-hax-bone-dim">Starting relay…</p>;
  const records = Object.entries(relay.state.records).sort((a, b) => b[1].acceptedAt - a[1].acceptedAt);
  const now = Date.now();

  return (
    <div className="space-y-3 text-[12px] text-hax-bone">
      <p className="bevel-in bg-hax-indigo-deep p-2 text-hax-lavender">
        <b className="text-hax-bone">This-device relay.</b> This browser keeps its own copy. Queue an outgoing envelope for offline pickup or use a paired Live Link for direct delivery.
      </p>
      <div className="grid grid-cols-3 gap-2 text-center">
        {([["Accepted", relay.acceptedCount], ["Duplicates suppressed", relay.count("duplicate")], ["Rejected", relay.count("rejected")]] as const).map(([l, v]) => (
          <div key={l} className="bevel-in bg-hax-black p-1.5"><div className="font-pixel text-[18px] text-hax-lavender" data-testid={`stat-${l}`}>{v}</div><div className="text-[10px] text-hax-bone-dim">{l}</div></div>
        ))}
      </div>
      <Section title="Hosted inbox"><HostedInbox /></Section>
      <Section title="Stored envelopes (ciphertext only)">
        {records.length === 0 ? (
          <p className="text-hax-bone-dim">Empty. Send something from Messenger — it lands here sealed.</p>
        ) : (
          <ul className="space-y-2">
            {records.map(([key, r]) => (
              <li key={key} className="border-b border-hax-indigo-deep pb-2">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className="text-hax-lavender">ID {r.env.id.slice(0, 12)}… · {nameOf(r.env.from)} → {nameOf(r.env.to)}</span>
                  <span className={r.env.exp > now ? "text-hax-ok" : "text-hax-bone-dim"}>{r.env.exp > now ? "live" : "expired"}</span>
                </div>
                <div className="text-hax-bone-dim">
                  sent {fmtTime(r.env.ts)} · expires {fmtTime(r.env.exp)} · accepted {fmtTime(r.acceptedAt)} · deliveries attempted {r.deliveries} · {Math.round((r.env.ct.length * 3) / 4)} B ciphertext
                </div>
                <Code className="mt-1 max-h-16">{r.env.ct.slice(0, 160)}…</Code>
                <div className="mt-1 flex flex-wrap gap-1">
                  <Btn onClick={() => { const rc = submitToRelay(r.env); setMsg(`Redeliver ${r.env.id.slice(0, 8)}: ${rc.result}${rc.reason ? ` (${rc.reason})` : ""}. Accepted count stays ${relay.acceptedCount}.`); }}>Redeliver</Btn>
                  <CopyBtn text={JSON.stringify(r.env)} label="Copy envelope" />
                  {hax.identities.some(i => i.id === r.env.from) && r.env.exp > now &&
                    <Btn onClick={async () => { try { const rc = await queueHosted(r.env); setMsg(rc.result === "accepted" ? "Queued for offline pickup." : "The mailbox already accepted this envelope."); } catch (error) { setMsg(error instanceof Error ? error.message : "Hosted inbox unavailable."); } }}>Queue in hosted inbox</Btn>}
                  {canSendTo(r.env.to) && <Btn onClick={() => setMsg(sendOverLink(r.env) ?? `Sent ${r.env.id.slice(0, 8)} over live link; watch for the peer receipt.`)}>Send over live link</Btn>}
                  {hax.deliveries[key] && <span className="self-center text-hax-lavender">{hax.deliveries[key].via === "mailbox" ? "Hosted inbox" : "Live Link"} · {hax.deliveries[key].status}</span>}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Section>
      {msg && <p role="status" className="text-hax-ok">{msg}</p>}
      <Section title="Delivery receipts">
        {relay.state.receipts.length === 0 ? <p className="text-hax-bone-dim">No deliveries yet.</p> : (
          <ul className="hax-scroll max-h-32 overflow-auto">
            {relay.state.receipts.slice(0, 40).map((rc, i) => (
              <li key={i}><span className="text-hax-bone-dim">{fmtTime(rc.at)}</span> {rc.id.slice(0, 10)}… <b className={rc.result === "accepted" ? "text-hax-ok" : rc.result === "duplicate" ? "text-hax-lavender" : "text-hax-red"}>{rc.result}</b>{rc.reason ? ` · ${rc.reason}` : ""}</li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Submit an envelope from another client">
        <textarea className={inputCls} rows={3} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder='{"v":1,"id":"…"}' spellCheck={false} />
        <div className="mt-1 flex gap-1">
          <Btn onClick={() => { try { const rc = submitToRelay(parseEnvelope(paste)); setMsg(`Submitted: ${rc.result}${rc.reason ? ` (${rc.reason})` : ""}`); } catch (e) { setMsg(e instanceof Error ? e.message : "Invalid envelope"); } }}>Submit</Btn>
          <Btn onClick={() => { if (confirm("Clear all envelopes and receipts on this device?")) { clearRelay(); setMsg("Relay cleared."); } }}>Clear relay</Btn>
        </div>
      </Section>
    </div>
  );
}
