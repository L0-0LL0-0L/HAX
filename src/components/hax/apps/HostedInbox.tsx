import { useState } from "react";
import { syncHostedInbox, useHax } from "@/lib/hax-store";
import { Btn, Field, inputCls } from "../ui";

export function HostedInbox() {
  const { identities } = useHax();
  const [selected, setSelected] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const id = selected || identities[0]?.id || "";
  async function sync() {
    setBusy(true);
    try {
      const { count } = await syncHostedInbox(id);
      setStatus(count ? `Stored and acknowledged ${count} envelope${count === 1 ? "" : "s"}.` : "No waiting messages.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Mailbox unavailable.");
    } finally { setBusy(false); }
  }
  return <div className="space-y-1">
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Hosted inbox for">
        <select aria-label="Hosted inbox for" className={inputCls} value={id} onChange={event => { setSelected(event.target.value); setStatus(""); }}>
          {identities.map(i => <option value={i.id} key={i.id}>{i.name}</option>)}
        </select>
      </Field>
      <Btn onClick={sync} disabled={!id || busy}>{busy ? "Checking inbox…" : "Check hosted inbox"}</Btn>
    </div>
    {status && <p role="status" className="text-hax-lavender">{status}</p>}
  </div>;
}
