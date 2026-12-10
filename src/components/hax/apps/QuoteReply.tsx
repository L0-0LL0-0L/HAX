import { useState } from "react";
import type { Envelope } from "@/lib/hax-crypto";
import type { HaxPayload } from "@/lib/meteora";
import { Btn, Field, inputCls } from "../ui";

type Props = {
  request: Envelope;
  onReply(payload: Extract<HaxPayload, {kind: "quote_reply"}>, expires: number): Promise<void>;
};
export function QuoteReply({ request, onReply }: Props) {
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState("");
  const [token, setToken] = useState("");
  const [seconds, setSeconds] = useState("60");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  async function submit() {
    setStatus("");
    setBusy(true);
    try {
      const validity = Number(seconds);
      if (!Number.isSafeInteger(validity) || validity <= 0 || validity > 86400) throw new Error("Use a validity of 1–86400 seconds.");
      const now = Date.now(), validUntil = Math.min(now + validity * 1000, request.exp);
      if (validUntil <= now) throw new Error("This request has expired.");
      await onReply({ kind: "quote_reply", requestId: request.id, quotedAmount: amount.trim(), quoteToken: token.trim(), validUntil }, validUntil - now);
      setEditing(false);
      setStatus("Quote sealed.");
    } catch (error) { setStatus(error instanceof Error ? error.message : "Could not reply."); }
    finally { setBusy(false); }
  }
  return <div className="mt-1 space-y-1">
    {editing ? <div className="grid gap-1 sm:grid-cols-2">
      <Field label="Quoted total"><input className={inputCls} inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} /></Field>
      <Field label="Quote token"><input className={inputCls} value={token} maxLength={32} placeholder="USDC" onChange={e => setToken(e.target.value)} /></Field>
      <Field label="Valid for (seconds)"><input className={inputCls} inputMode="numeric" value={seconds} onChange={e => setSeconds(e.target.value)} /></Field>
      <div className="flex items-end gap-1"><Btn disabled={busy} onClick={submit}>Send quote reply</Btn><Btn disabled={busy} onClick={() => setEditing(false)}>Cancel</Btn></div>
    </div> : <Btn onClick={() => { setEditing(true); setStatus(""); }}>Reply with quote</Btn>}
    {status && <p role="status" className="text-hax-lavender">{status}</p>}
  </div>;
}
