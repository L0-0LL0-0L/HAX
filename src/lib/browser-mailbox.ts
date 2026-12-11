import type { Envelope, Identity } from "./hax-crypto";
import { queueHosted, syncHostedInbox as sync } from "./hax-store";

export async function putMailboxEnvelope(envelope: Envelope) {
  try { const result = await queueHosted(envelope); return { ok: true as const, ...result }; }
  catch (error) { return { ok: false as const, error: error instanceof Error ? error.message : "Mailbox delivery failed." }; }
}
export async function syncHostedInbox(identity: Identity) {
  try { const { count } = await sync(identity.id); return { ok: true as const, pulled: count, acked: count, errors: [] }; }
  catch (error) { return { ok: false as const, pulled: 0, acked: 0, errors: [error instanceof Error ? error.message : "Inbox refresh failed."] }; }
}
