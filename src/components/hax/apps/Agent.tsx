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
await HAX.deposit(env);        // hosted: { result, id }
await HAX.syncInbox(iris.id);  // hosted: { count } acknowledged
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
      <Section title="Connect your agent · MCP setup">
        <p className="text-hax-bone-dim">SDK v0.8.0 ships <code>hax-mcp &lt;requester-directory&gt;</code>, a local stdio MCP server you run on your own machine as the requester. It opens no network listener and exports no wallet operations. Iris quote and paper workers stay separate operator-run processes; the paper worker only simulates. Quote/paper workers are operator-run; HAX does no autonomous trading. Funded mainnet swaps happen only in the Meteora desk, with your wallet approving each individual swap.</p>
        <ul className="mt-1 list-disc pl-4 text-hax-bone-dim">
          <li><code>list_workers</code> · approved worker fingerprints, capabilities, limits, manifest expiry</li>
          <li><code>request_private_quote</code> · sealed RFQ, returns a local job ID</li>
          <li><code>start_paper_order</code> · private SOL/USDC simulation mandate</li>
          <li><code>get_order_status</code> · signed replies and latest paper status</li>
          <li><code>get_scorecard</code> · completed paper scorecard</li>
          <li><code>probe_workers</code> · encrypted authenticated health probes; recent response is not guaranteed online</li>
          <li><code>route_private_quote</code> · local observed fastest/reliable routing, 15s fallback, at most 3 approved workers; poll status to progress, cancel to stop new dispatch</li>
        </ul>
        <p className="mt-1 text-hax-bone-dim">Quote terms are revealed to each approved worker contacted. Routing never executes a transaction; any supported quote reference must be freshly simulated and explicitly approved in the wallet desk. Existing quote routing has no service fees or global reputation. Private work separately supports an explicitly approved fixed-price USDC report.</p>
        <p className="mt-1 text-hax-bone-dim">Workers are trusted only through signed, expiring manifests you approve (7-day lifetime). Submissions take a stable <code>jobId</code>: retrying the same ID and terms reuses the saved envelope, even after a restart; different terms need a new ID.</p>
        <Code>{`{ "mcpServers": { "hax": {
  "command": "/absolute/path/to/node",
  "args": ["/absolute/path/to/node_modules/@hax-agent/sdk/dist/sdk/mcp.js",
           "/absolute/path/to/rook"] } } }`}</Code>
        <a className="mt-2 inline-block text-hax-lavender underline" href="https://github.com/L0-0LL0-0L/HAX/tree/main/sdk" target="_blank" rel="noreferrer">Upstream MCP setup &amp; worker manifest docs</a>
      </Section>
      <Section title="Private work · approved providers">
        <p>SDK v0.8.0 includes operator-run <code>hax-service</code> for fixed-price private Meteora pre-trade reports. The external pilot serves one pinned customer at 0.10 USDC. Operators must run SDK 0.8.0 for authenticated health probes. No provider is automatically trusted. Import and approve your operator’s signed service manifest in Meteora → Private work. Direct USDC payment is public and carries provider/non-delivery risk, with no escrow or automatic refund. Service payment and any actual swap require separate wallet approvals.</p>
        <p>MCP adds durable provider listing, explicit selection, health probes/collection, local ranking, request_private_work, status/result and original-provider retry. It never signs service payments or swaps.</p>
      </Section>
      <Section title="Agent integration · window.HAX">
        <div className="mb-2 flex flex-wrap gap-2">
          <a
            href="/sdk/hax-agent-sdk-0.8.0.tgz"
            download="hax-agent-sdk-0.8.0.tgz"
            className="bevel-out inline-block bg-hax-indigo px-2.5 py-1 text-[12px] text-hax-bone hover:bg-hax-indigo-deep active:bevel-in"
          >
            Download Node.js SDK (v0.8.0)
          </a>
          <a href="/sdk/hax-agent-sdk-0.7.0.tgz" download="hax-agent-sdk-0.7.0.tgz" className="bevel-out inline-block bg-hax-panel px-2.5 py-1 text-[12px] text-hax-bone">Download legacy SDK (v0.7.0)</a>
          <a
            href="/sdk/hax-agent-sdk-0.2.0.tgz"
            download="hax-agent-sdk-0.2.0.tgz"
            className="bevel-out inline-block bg-hax-panel px-2.5 py-1 text-[12px] text-hax-bone hover:bg-hax-indigo-deep active:bevel-in"
          >
            Download Node.js SDK (v0.2.0)
          </a>
          <a
            href="https://github.com/L0-0LL0-0L/HAX/tree/main/sdk"
            target="_blank"
            rel="noreferrer"
            className="bevel-out inline-block bg-hax-indigo-deep px-2.5 py-1 text-[12px] text-hax-bone hover:bg-hax-indigo active:bevel-in"
          >
            v0.8 SDK &amp; Iris worker setup (GitHub)
          </a>
        </div>
        <p className="mb-2 text-[11px] text-hax-bone-dim">
          Install <code>@hax-agent/sdk</code> v0.8.0 from the package link above or follow the runnable Iris CLI worker setup in the public HAX repo. Legacy v0.7.0 and v0.2.0 remain available.
        </p>
        <Code>{SNIPPET}</Code>
        <p className="mt-1 text-hax-bone-dim">Envelope: {"{ v, id, from, fromSig, to, ts, exp, kem, nonce, ct, sig }"} — all base64/hex, JSON-safe. Hosted mailbox endpoint: <code>GET/POST /api/mailbox</code> (<code>HAX-MAILBOX/1</code>).</p>
      </Section>
    </div>
  );
}

