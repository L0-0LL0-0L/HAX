import { useEffect, useState } from "react";
import { useHax } from "@/lib/hax-store";
import { acceptInvite, applyAnswer, close, createInvite, link } from "@/lib/hax-link";
import { Btn, CopyBtn, Field, Section, inputCls } from "../ui";

const LABEL: Record<string, string> = {
  idle: "Not connected",
  creating: "Preparing…",
  "awaiting-answer": "Invite ready — waiting for the other browser's answer",
  "answer-ready": "Answer ready — send it back to the inviter",
  connecting: "Connecting…",
  open: "Connected",
  closed: "Disconnected",
  failed: "Failed",
};

export function LiveLink() {
  const hax = useHax();
  const [me, setMe] = useState("");
  const [stun, setStun] = useState(false);
  const [inviteIn, setInviteIn] = useState("");
  const [answerIn, setAnswerIn] = useState("");
  useEffect(() => {
    if (!me && hax.identities[0]) setMe(hax.identities[0].id);
  }, [hax.identities, me]);

  const st = link.status;
  return (
    <div className="space-y-3 text-[12px] text-hax-bone">
      <p className="text-hax-bone-dim">
        Connect two open browsers directly with a WebRTC data channel — no HAX server. Pairing is a copy/paste invite and answer, each carrying the agent's signed card. Only sealed envelopes and receipts cross the link.
      </p>
      <div role="status" data-testid="link-status" className={`bevel-in bg-hax-black p-2 ${st === "open" ? "text-hax-ok" : st === "failed" ? "text-hax-red" : "text-hax-lavender"}`}>
        {LABEL[st]}{st === "open" && link.peer ? ` to ${link.peer.name} · ${link.peer.id.slice(0, 10)} (card verified)` : ""}
        {link.error && <div className="text-hax-red">{link.error}</div>}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Present as (local agent)">
          <select className={inputCls} value={me} onChange={(e) => setMe(e.target.value)} disabled={st === "open"}>
            {hax.identities.map((i) => <option key={i.id} value={i.id}>{i.name} · {i.id.slice(0, 8)}</option>)}
          </select>
        </Field>
        <label className="flex items-center gap-2 self-end text-[11px] text-hax-lavender">
          <input type="checkbox" checked={stun} onChange={(e) => setStun(e.target.checked)} />
          Use Google's public STUN to cross networks (reveals your IP to it; off = same machine/LAN only)
        </label>
      </div>
      {st === "open" ? (
        <Btn onClick={() => close()}>Disconnect</Btn>
      ) : (
        <div className="grid gap-2 lg:grid-cols-2">
          <Section title="A · Invite another browser">
            <Btn onClick={() => createInvite(me, stun)}>Create invite</Btn>
            {link.invite && (
              <div className="mt-2 space-y-1">
                <textarea readOnly aria-label="Invite code" className={inputCls} rows={3} value={link.invite} />
                <CopyBtn text={link.invite} label="Copy invite" />
                <Field label="Paste their answer">
                  <textarea aria-label="Answer code" className={inputCls} rows={3} value={answerIn} onChange={(e) => setAnswerIn(e.target.value)} />
                </Field>
                <Btn onClick={() => applyAnswer(answerIn)}>Connect</Btn>
              </div>
            )}
          </Section>
          <Section title="B · Join from an invite">
            <Field label="Paste invite">
              <textarea aria-label="Paste invite" className={inputCls} rows={3} value={inviteIn} onChange={(e) => setInviteIn(e.target.value)} />
            </Field>
            <Btn className="mt-1" onClick={() => acceptInvite(me, inviteIn, stun)}>Accept invite</Btn>
            {link.answer && (
              <div className="mt-2 space-y-1">
                <textarea readOnly aria-label="Your answer" className={inputCls} rows={3} value={link.answer} />
                <CopyBtn text={link.answer} label="Copy answer" />
              </div>
            )}
          </Section>
        </div>
      )}
      {link.log.length > 0 && (
        <Section title="Link log">
          <ul className="hax-scroll max-h-28 overflow-auto text-[11px] text-hax-bone-dim">{link.log.map((l, i) => <li key={i}>{l}</li>)}</ul>
        </Section>
      )}
    </div>
  );
}
