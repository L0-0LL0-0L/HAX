import { useState } from "react";
import { queueHosted, sealFor, useHax } from "@/lib/hax-store";
import { paperOrder } from "@/lib/paper-order";
import { Btn, Field, Section, inputCls } from "../ui";

export function PaperDesk() {
  const hax = useHax();
  const contacts = hax.contacts.filter((c) => c.verified && c.cardSig);
  const [from, setFrom] = useState(""),
    [to, setTo] = useState("");
  const [sol, setSol] = useState("1"),
    [floor, setFloor] = useState(""),
    [minutes, setMinutes] = useState("30");
  const [busy, setBusy] = useState(false),
    [status, setStatus] = useState("");
  const sender = from || hax.identities[0]?.id || "";
  async function send() {
    setBusy(true);
    try {
      const order = paperOrder({
        kind: "paper_sell_v1",
        sol,
        floor,
        minutes: Number(minutes),
      });
      const env = sealFor(
        sender,
        to,
        { kind: "text", body: JSON.stringify(order) },
        order.minutes * 60_000,
      );
      await queueHosted(env);
      setStatus(
        "Queued paper order " +
          env.id +
          ". Collect the signed scorecard in Messenger after expiry.",
      );
    } catch (e) {
      setStatus(e instanceof Error ? e.message : "Order delivery failed.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section title="Iris paper trading · SOL → USDC">
      <div className="space-y-2">
        <p>
          Compare simulated Meteora fills against selling immediately and
          selling every five minutes. No wallet signature or funds required.
        </p>
        <Field label="Requester">
          <select
            className={inputCls}
            value={sender}
            onChange={(e) => setFrom(e.target.value)}
          >
            {hax.identities.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Paper worker">
          <select
            className={inputCls}
            value={to}
            onChange={(e) => setTo(e.target.value)}
          >
            <option value="">Choose a dedicated paper worker</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Sell amount (SOL)">
          <input
            className={inputCls}
            value={sol}
            onChange={(e) => setSol(e.target.value)}
            inputMode="decimal"
          />
        </Field>
        <Field label="Minimum USDC per SOL">
          <input
            className={inputCls}
            value={floor}
            onChange={(e) => setFloor(e.target.value)}
            inputMode="decimal"
          />
        </Field>
        <Field label="Duration (minutes)">
          <input
            className={inputCls}
            value={minutes}
            onChange={(e) => setMinutes(e.target.value)}
            type="number"
            min="1"
            max="60"
          />
        </Field>
        <Btn
          disabled={busy || !sender || !to || !floor}
          onClick={() => void send()}
        >
          Send private paper order
        </Btn>
        {status && <p role="status">{status}</p>}
      </div>
    </Section>
  );
}
