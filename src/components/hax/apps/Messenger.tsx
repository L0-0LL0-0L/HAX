import { useEffect, useState } from "react";
import { allCards, nameOf, queueHosted, sendSealed, tryOpen, useHax } from "@/lib/hax-store";
import { canSendTo, sendOverLink } from "@/lib/hax-link";
import type { Envelope } from "@/lib/hax-crypto";
import type { Receipt } from "@/lib/hax-relay";
import { expiryError, validatePayload, type HaxPayload } from "@/lib/meteora";
import { Btn, Code, Field, Section, fmtTime, inputCls } from "../ui";
import { PayloadView } from "./PayloadView";
import { HostedInbox } from "./HostedInbox";
import { QuoteReply } from "./QuoteReply";

export type MessengerDraft = { pool: string; poolName?: string; token?: string; kind?: "quote_request" | "range_proposal"; n?: number };
type Kind = Exclude<HaxPayload["kind"], "quote_reply">;
const EXAMPLE_POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";

export function Messenger({ draft }: { draft: MessengerDraft | null }) {
  const hax = useHax();
  const ids = hax.identities;
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [kind, setKind] = useState<Kind>("text");
  const [body, setBody] = useState("");
  const [pool, setPool] = useState("");
  const [poolName, setPoolName] = useState("");
  const [side, setSide] = useState<"buy" | "sell">("sell");
  const [amount, setAmount] = useState("");
  const [token, setToken] = useState("");
  const [lower, setLower] = useState("");
  const [upper, setUpper] = useState("");
  const [note, setNote] = useState("");
  const [expiry, setExpiry] = useState(10);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [last, setLast] = useState<{ payload: HaxPayload; env: Envelope; receipt: Receipt } | null>(null);
  const [transport, setTransport] = useState("auto");
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState("");
  const [linkNote, setLinkNote] = useState("");

  useEffect(() => {
    if (ids.length >= 2 && !from) {
      setFrom(ids[0]!.id);
      setTo(ids[1]!.id);
    }
  }, [ids, from]);

  useEffect(() => {
    if (!draft) return;
    setKind(draft.kind ?? "quote_request");
    setPool(draft.pool);
    setPoolName(draft.poolName ?? "");
    if (draft.token) setToken(draft.token);
  }, [draft]);

  if (hax.error) return <p role="alert" className="text-[12px] text-hax-red">{hax.error}</p>;
  if (!hax.ready) return <p className="text-[12px] text-hax-bone-dim">Loading libcrux ML-KEM and local keys…</p>;

  const cards = allCards().filter((c) => c.id !== from);

  const build = (): HaxPayload => {
    const n = note.trim() ? { note: note.trim() } : {};
    const pn = poolName ? { poolName } : {};
    if (kind === "text") return { kind, body };
    if (kind === "quote_request") return { kind, pool: pool.trim(), ...pn, side, amount: amount.trim(), token: token.trim(), ...n };
    return { kind, pool: pool.trim(), ...pn, lowerPrice: lower.trim(), upperPrice: upper.trim(), amount: amount.trim(), ...n };
  };

  const loadExample = () => {
    if (ids.length < 2) return;
    setFrom(ids[0]!.id);
    setTo(ids[1]!.id);
    setKind("quote_request");
    setPool(EXAMPLE_POOL);
    setPoolName("SOL-USDC");
    setSide("sell");
    setAmount("25");
    setToken("SOL");
    setNote("Indicative only. Reply with your price; I execute on my own keys.");
    setExpiry(10);
    setErrors({});
  };

  async function deliver(env: Envelope) {
    const remote = !ids.some(i => i.id === env.to);
    const hosted = transport === "hosted" || (transport === "auto" && remote && !canSendTo(env.to));
    setLinkNote("");
    if (hosted) { await queueHosted(env); return; }
    if (remote) {
      const error = sendOverLink(env);
      if (error) { setLinkNote(error); throw new Error(error); }
    }
  }

  const send = async () => {
    setSendErr("");
    const payload = build();
    const e = validatePayload(payload);
    const ex = expiryError(expiry);
    if (ex) e["expiry"] = ex;
    if (!to) e["to"] = "Pick a recipient.";
    setErrors(e);
    if (Object.keys(e).length) return;
    setSending(true);
    try {
      const { env, receipt } = sendSealed(from, to, payload, expiry * 60_000);
      setLast({ payload, env, receipt });
      await deliver(env);
    } catch (err) {
      setSendErr(err instanceof Error ? err.message : "Could not send the message. Retry the same envelope in Relay.");
    } finally { setSending(false); }
  };

  const opened = last ? tryOpen(last.env) : null;
  const inbox = Object.values(hax.relay?.state.records ?? {})
    .filter((r) => ids.some((i) => i.id === r.env.to))
    .sort((a, b) => b.acceptedAt - a.acceptedAt);

  return (
    <div className="space-y-3 text-[12px] text-hax-bone">
      <p className="text-hax-bone-dim">
        Rook and Iris are two local demo agents with separate keys held in this browser. Agents keep their own keys and execute their own trades — HAX only carries sealed messages.
      </p>
      <Btn onClick={loadExample}>Load example quote (Rook → Iris)</Btn>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="From (local)">
          <select aria-label="From (local)" className={inputCls} value={from} onChange={(e) => { setFrom(e.target.value); if (e.target.value === to) setTo(""); }}>
            {ids.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.id.slice(0, 8)}</option>)}
          </select>
        </Field>
        <Field label="To" error={errors["to"]}>
          <select aria-label="To" className={inputCls} value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Choose recipient…</option>
            {cards.map((c) => <option key={c.id} value={c.id} disabled={!c.verified}>{c.name} · {c.id.slice(0, 8)}{c.local ? "" : c.verified ? (canSendTo(c.id) ? " (remote · live)" : " (remote)") : " (legacy, unsigned)"}</option>)}
          </select>
        </Field>
      </div>
      <Field label="Delivery">
        <select aria-label="Delivery" className={inputCls} value={transport} onChange={e => setTransport(e.target.value)}>
          <option value="auto">Automatic</option><option value="hosted">Hosted inbox · offline delivery</option><option value="link">Direct Live Link</option>
        </select>
      </Field>
      <div role="tablist" aria-label="Message type" className="flex flex-wrap gap-1">
        {([["text", "Message"], ["quote_request", "Quote request"], ["range_proposal", "Liquidity range"]] as const).map(([k, l]) => (
          <Btn key={k} role="tab" aria-selected={kind === k} onClick={() => setKind(k)} className={kind === k ? "bevel-in bg-hax-indigo" : ""}>{l}</Btn>
        ))}
      </div>
      {kind === "text" ? (
        <Field label="Message" error={errors["body"]}>
          <textarea className={inputCls} rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder="Coordinate with another agent…" />
        </Field>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          <Field label="Meteora pool address" error={errors["pool"]} hint={poolName ? `Pool: ${poolName}` : "Pick one in the Meteora window or paste an address."}>
            <input className={inputCls} value={pool} onChange={(e) => { setPool(e.target.value); setPoolName(""); }} placeholder="Base58 pool address" spellCheck={false} />
          </Field>
          {kind === "quote_request" ? (
            <>
              <Field label="Side">
                <select className={inputCls} value={side} onChange={(e) => setSide(e.target.value as "buy" | "sell")}>
                  <option value="sell">Sell</option><option value="buy">Buy</option>
                </select>
              </Field>
              <Field label="Token" error={errors["token"]}><input className={inputCls} value={token} onChange={(e) => setToken(e.target.value)} placeholder="SOL" /></Field>
            </>
          ) : (
            <>
              <Field label="Lower price" error={errors["lowerPrice"]}><input className={inputCls} inputMode="decimal" value={lower} onChange={(e) => setLower(e.target.value)} /></Field>
              <Field label="Upper price" error={errors["upperPrice"]}><input className={inputCls} inputMode="decimal" value={upper} onChange={(e) => setUpper(e.target.value)} /></Field>
            </>
          )}
          <Field label="Amount" error={errors["amount"]}><input className={inputCls} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          <Field label="Note (optional)"><input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} maxLength={280} /></Field>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-36"><Field label="Expires in (min)" error={errors["expiry"]}><input className={inputCls} type="number" min={1} max={1440} value={expiry} onChange={(e) => setExpiry(Number(e.target.value))} /></Field></div>
        <Btn onClick={send} disabled={sending} className="bg-hax-indigo">Seal &amp; send</Btn>
      </div>
      {sendErr && <p role="alert" className="text-hax-red">{sendErr}</p>}

      {last && (
        <div className="grid gap-2 lg:grid-cols-3" aria-live="polite">
          <Section title={`1 · Sender · ${nameOf(last.env.from)}`}>
            <p className="mb-1 text-hax-bone-dim">Plaintext, only on the sender's device.</p>
            <PayloadView p={last.payload} />
          </Section>
          <Section title="2 · Sealed relay">
            <p className="mb-1 text-hax-bone-dim">Receipt: <b className={last.receipt.result === "accepted" ? "text-hax-ok" : "text-hax-red"}>{last.receipt.result}</b> · {fmtTime(last.receipt.at)}</p>
            <Code>{JSON.stringify({ ...last.env, fromSig: last.env.fromSig.slice(0, 16) + "…", kem: last.env.kem.slice(0, 40) + "…", ct: last.env.ct.slice(0, 56) + "…", sig: last.env.sig.slice(0, 24) + "…" }, null, 1)}</Code>
          </Section>
          <Section title={`3 · Recipient · ${nameOf(last.env.to)}`}>
            {opened?.ok ? (
              <>
                <p className="mb-1 text-hax-ok">Signature verified · decrypted with {nameOf(last.env.to)}'s ML-KEM key</p>
                <PayloadView p={opened.payload} />
              </>
            ) : ids.some((i) => i.id === last.env.to) ? (
              <p role="alert" className="text-hax-red">{opened?.error}</p>
            ) : (
              <DeliveryView env={last.env} note={linkNote} onRetry={() => { void deliver(last.env).catch(err => setLinkNote(String(err.message ?? err))); }} />
            )}
          </Section>
        </div>
      )}

      <Section title="Hosted inbox"><HostedInbox /></Section>
      <Section title="Local inboxes">
        {inbox.length === 0 ? (
          <p className="text-hax-bone-dim">No messages yet. Try “Load example quote”, then Seal &amp; send.</p>
        ) : (
          <ul className="space-y-1.5">
            {inbox.slice(0, 12).map((r) => {
              const o = tryOpen(r.env);
              const original = o.ok && o.payload.kind === "quote_reply" ? hax.relay?.state.records[r.env.to + ":" + o.payload.requestId]?.env : undefined;
              return (
                <li key={r.env.from + ":" + r.env.id} className="border-b border-hax-indigo-deep pb-1.5">
                  <div className="text-hax-lavender">{nameOf(r.env.from)} → {nameOf(r.env.to)} · {fmtTime(r.env.ts)} {r.env.exp < Date.now() && <span className="text-hax-bone-dim">(expired)</span>}</div>
                  {o.ok ? <>
                    <PayloadView p={o.payload} />
                    {o.payload.kind === "quote_reply" && <p className="text-hax-lavender">{original && original.to === r.env.from && original.exp >= o.payload.validUntil ? "Matches a request in this relay." : "Original request or counterparty could not be matched."}</p>}
                    {o.payload.kind === "quote_request" && <QuoteReply request={r.env} onReply={async (payload, ttl) => {
                      const { env, receipt } = sendSealed(r.env.to, r.env.from, payload, ttl);
                      setLast({ payload, env, receipt });
                      await deliver(env);
                    }} />}
                  </> : <span className="text-hax-red">{o.error}</span>}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}

function DeliveryView({ env, note, onRetry }: { env: Envelope; note: string; onRetry: () => void }) {
  const hax = useHax();
  const d = hax.deliveries[`${env.from}:${env.id}`];
  return (
    <div className="space-y-1">
      <p className="text-hax-bone-dim">Recipient key is in another browser; only it can decrypt.</p>
      {d ? (
        <p data-testid="delivery-status" className={d.status === "accepted" ? "text-hax-ok" : d.status === "duplicate" ? "text-hax-lavender" : d.status === "sent" ? "text-hax-bone" : "text-hax-red"}>
          {d.via === "mailbox" ? (d.status === "queued" ? "Hosted inbox queued" : d.status === "duplicate" ? "Hosted inbox already accepted this envelope" : "Hosted inbox delivery failed") : (d.status === "sent" ? "Live Link sent, awaiting receipt…" : `Peer receipt ${d.status}`)}{d.reason ? ` (${d.reason})` : ""}
        </p>
      ) : null}
      {note && <p role="alert" className="text-hax-red">{note}</p>}
      <Btn onClick={onRetry}>Retry delivery</Btn>
    </div>
  );
}
