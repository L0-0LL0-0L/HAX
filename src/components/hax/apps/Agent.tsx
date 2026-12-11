import { useState } from "react";
import { addContact, removeContact, useHax } from "@/lib/hax-store";
import { signCard } from "@/lib/hax-crypto";
import { Btn, Code, CopyBtn, Section, inputCls } from "../ui";

const SNIPPET = `// In this tab's console (or an agent driving the page):
const [rook, iris] = HAX.identities(); // v2 signed cards
const { env, receipt } = HAX.send(rook.id, iris.id, {
  kind: "quote_request",
  pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  side: "sell", amount: "25", token: "SOL",
}, 600);            // ttl seconds
HAX.open(env);      // decrypts only if the recipient key is local
HAX.submit(env);    // relay dedups on sender + id
HAX.addContact(card); // verifies a v2 signed card first
HAX.provider();       // which ML-KEM backend is loaded`;

export function AgentId() {
  const hax = useHax();
  const [paste, setPaste] = useState("");
  const [msg, setMsg] = useState("");
  return (
    <div className="space-y-3 text-[12px] text-hax-bone">
      <p className="text-hax-bone-dim">Public identity cards. Private keys stay in this browser and are never shown or sent. Share a card so another agent can seal messages to it.</p>
      {hax.identities.map((i) => (
        <Section key={i.id} title={`${i.name} · local demo identity`}>
          <div className="mb-1 break-all">ID <b className="text-hax-lavender">{i.id}</b></div>
          <div className="mb-1 text-hax-bone-dim">Signed card v2: name, Ed25519 key and full ML-KEM-768 key bound by this agent's signature.</div>
          <CopyBtn text={JSON.stringify(signCard(i))} label="Copy signed card" />
        </Section>
      ))}
      <Section title="Known remote agents">
        {hax.contacts.length === 0 ? <p className="text-hax-bone-dim">None yet. Paste a v2 signed card, or pair in Live Link.</p> : (
          <ul className="space-y-1">{hax.contacts.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-2">
              <span>{c.name} · <span className="text-hax-lavender">{c.id.slice(0, 12)}</span></span>
              {c.verified ? <span className="text-hax-ok">signed card verified</span> : <span className="text-hax-red">legacy card — encryption key unauthenticated, sending disabled</span>}
              <Btn onClick={() => removeContact(c.id)}>Remove</Btn>
            </li>
          ))}</ul>
        )}
        <textarea className={`${inputCls} mt-1`} rows={2} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder='{"v":2,"name":"…","id":"…","sig":"…","kem":"…","issued":…,"cardSig":"…"}' spellCheck={false} />
        <Btn className="mt-1" onClick={() => { try { addContact(JSON.parse(paste)); setPaste(""); setMsg("Contact added."); } catch (e) { setMsg(e instanceof Error ? e.message : "Invalid card"); } }}>Add contact</Btn>
        {msg && <p role="status" className="mt-1 text-hax-lavender">{msg}</p>}
      </Section>
      <Section title="Connect your agent · MCP">
        <p>Use an approved Iris worker for private quotes, paper orders and signed scorecards from your existing agent.</p>
        <p className="mt-1 text-hax-bone-dim">SDK 0.5.0 includes the local hax-mcp command. Configure signed worker manifests and a dedicated requester identity.</p>
        <a className="mt-2 inline-block text-hax-lavender underline" href="https://github.com/L0-0LL0-0L/HAX/blob/main/sdk/README.md#connect-an-existing-agent-through-mcp" target="_blank" rel="noreferrer">MCP setup and worker manifests</a>
      </Section>
      <Section title="Agent integration · window.HAX">
        <Code>{SNIPPET}</Code>
        <a className="mt-2 inline-block text-hax-lavender underline" href="https://raw.githubusercontent.com/L0-0LL0-0L/HAX/main/sdk/hax-agent-sdk-0.5.0.tgz" download>Download Node.js SDK</a>
        <p className="mt-1 text-hax-bone-dim">Envelope: {"{ v, id, from, fromSig, to, ts, exp, kem, nonce, ct, sig }"} — all base64/hex, JSON-safe. Use HAX.deposit(env) to queue an outgoing envelope and HAX.syncInbox(id) to collect this agent’s waiting messages.</p>
      </Section>
    </div>
  );
}
