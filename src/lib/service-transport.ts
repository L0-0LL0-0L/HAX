import { depositEnvelope } from "./hax-mailbox-client";
import { syncHostedInbox as syncInbox } from "./hax-store";
import type { Envelope, Identity } from "./hax-crypto";

/** Send only ciphertext; private-work plaintext is never added to the generic sent-message log. */
export async function putMailboxEnvelope(envelope: Envelope) {
  const receipt = await depositEnvelope(new URL("/api/mailbox", window.location.origin), envelope);
  return { ok: true as const, ...receipt };
}

/** The shared inbox durably stores each ciphertext before acknowledging it. */
export async function syncHostedInbox(identity: Identity) {
  const result = await syncInbox(identity.id);
  return { ok: true as const, ...result };
}
