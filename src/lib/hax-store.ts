// Client-side state: local identities (private keys never leave this browser), verified contacts,
// the this-device relay, and live WebRTC links.
import { useSyncExternalStore } from "react";
import {
  createIdentity, kemProvider, open, seal, setKem, signCard, toCard, verifyCard,
  type Contact, type Envelope, type Identity, type IdentityCard, type SignedCard,
} from "./hax-crypto";
import { instantiateLibcrux } from "./mlkem-libcrux";
import { Relay, type Receipt } from "./hax-relay";
import type { HaxPayload } from "./meteora";
import { ackEnvelope, depositEnvelope, pullMailbox } from "./hax-mailbox-client";
import { temporalError } from "./hax-crypto";

const K_ID = "hax.identities.v1";
const K_CONTACTS = "hax.contacts.v1";
const K_RELAY = "hax.relay.v1";
const OUTGOING_QUOTE = "hax.outgoing-quote.v1:";
const HOSTED_RECORD = "hax.inbox.hosted.v1:";
const K_DELIV = "hax.deliveries.v1";
const K_SENT = "hax.sent.v1";

export type Delivery = { key: string; via: "link" | "mailbox"; to: string; status: "queued" | "sent" | Receipt["result"] | "failed"; reason?: string; at: number };

type Snapshot = {
  ready: boolean;
  error: string | null;
  provider: string | null;
  identities: Identity[];
  contacts: Contact[];
  relay: Relay | null;
  deliveries: Record<string, Delivery>;
  tick: number;
  sent: Record<string, { from: string; to: string; exp: number; payload: HaxPayload }>;
};
let snap: Snapshot = { ready: false, error: null, provider: null, identities: [], contacts: [], relay: null, deliveries: {}, tick: 0, sent: {} };
const subs = new Set<() => void>();
export const emit = () => {
  snap = { ...snap, tick: snap.tick + 1 };
  subs.forEach((f) => f());
};
const readJson = <T,>(k: string, d: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : d;
  } catch {
    return d;
  }
};

let started = false;
export async function initStore() {
  if (started || typeof window === "undefined") return;
  started = true;
  try {
    // Load the libcrux WASM before any key generation, sealing or opening.
    setKem(await instantiateLibcrux(fetch("/wasm/hax_mlkem.wasm")));
  } catch (e) {
    console.error(e);
    snap = { ...snap, error: "The libcrux ML-KEM module failed to load, so HAX will not generate keys or seal messages. Reload to retry." };
    emit();
    return;
  }
  let ids = readJson<Identity[]>(K_ID, []);
  if (ids.length < 2) ids = [createIdentity("Rook"), createIdentity("Iris")];
  // Existing identities get a fixed issue time so their derived signed cards stay stable.
  ids = ids.map((i) => (i.issued ? i : { ...i, issued: Date.now() }));
  localStorage.setItem(K_ID, JSON.stringify(ids));
  // Old contacts had no card signature: keep them visible but unverified and unsendable.
  const contacts = readJson<Contact[]>(K_CONTACTS, []).map((c) => {
    if (!c.cardSig) return { ...c, verified: false };
    try {
      verifyCard({ ...c, v: 2 } as SignedCard);
      return { ...c, verified: true };
    } catch {
      return { ...c, verified: false };
    }
  });
  const relay = new Relay({ get: () => localStorage.getItem(K_RELAY), set: (v) => localStorage.setItem(K_RELAY, v) });
  for (const key of Object.keys(localStorage).filter(k => k.startsWith(OUTGOING_QUOTE))) {
    if (Number(localStorage.getItem(key)) <= Date.now()) localStorage.removeItem(key);
  }
  for (const key of Object.keys(localStorage).filter(k => k.startsWith(HOSTED_RECORD))) {
    try {
      const env = JSON.parse(localStorage.getItem(key)!) as Envelope;
      if (temporalError(env)) localStorage.removeItem(key);
      else if (ids.some(i => i.id === env.to) && !relay.state.records[env.from + ":" + env.id]) relay.submit(env);
    } catch { /* An unreadable local record must not prevent the desktop from starting. */ }
  }
  snap = { ...snap, ready: true, provider: kemProvider(), identities: ids, contacts, relay, deliveries: readJson(K_DELIV, {}) };
  snap.sent = readJson(K_SENT, {});
  emit();
  exposeApi();
}

export const useHax = () =>
  useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => snap,
    () => snap,
  );
export const getSnap = () => snap;

export const localCards = (): IdentityCard[] => snap.identities.map(toCard);
export const allCards = (): (IdentityCard & { verified: boolean; local: boolean })[] => [
  ...snap.identities.map((i) => ({ ...toCard(i), verified: true, local: true })),
  ...snap.contacts.map((c) => ({ ...toCard(c), verified: c.verified, local: false })),
];
export const nameOf = (id: string) => allCards().find((c) => c.id === id)?.name ?? `${id.slice(0, 8)}…`;
export const localIdentity = (id: string) => snap.identities.find((i) => i.id === id);
export const signedCardFor = (id: string) => {
  const i = localIdentity(id);
  return i ? signCard(i) : null;
};

const saveContacts = () => localStorage.setItem(K_CONTACTS, JSON.stringify(snap.contacts));

/** Adds or refreshes a contact from a v2 signed card. Throws when verification fails. */
export function addContact(raw: unknown): SignedCard {
  const card = verifyCard(raw as Partial<SignedCard>);
  if (snap.identities.some((i) => i.id === card.id)) throw new Error("That is one of this device's own identities.");
  const prev = snap.contacts.find((c) => c.id === card.id);
  if (prev?.verified && prev.kem !== card.kem && (prev.issued ?? 0) >= card.issued)
    throw new Error("A newer card for this agent is already stored.");
  snap.contacts = [...snap.contacts.filter((c) => c.id !== card.id), { ...toCard(card), verified: true, issued: card.issued, cardSig: card.cardSig }];
  saveContacts();
  emit();
  return card;
}

export function removeContact(id: string) {
  snap.contacts = snap.contacts.filter((c) => c.id !== id);
  saveContacts();
  emit();
}

export function sealFor(fromId: string, toId: string, payload: HaxPayload, ttlMs: number): Envelope {
  const sender = localIdentity(fromId);
  if (!sender) throw new Error("Sender key is not on this device.");
  const local = localIdentity(toId);
  let to: IdentityCard;
  if (local) to = signCard(local); // verified below like any card
  else {
    const c = snap.contacts.find((x) => x.id === toId);
    if (!c) throw new Error("Unknown recipient.");
    if (!c.verified || !c.cardSig) throw new Error("This contact has a legacy, unsigned card. Import a v2 signed card before sending.");
    to = c;
  }
  // Verify the recipient's full card (signing + KEM key) right before sealing.
  verifyCard({ ...(to as SignedCard), v: 2, issued: (to as Contact).issued ?? (local?.issued ?? 0) });
  return seal(sender, to, payload, ttlMs);
}

export function sendSealed(fromId: string, toId: string, payload: HaxPayload, ttlMs: number) {
  if (!snap.relay) throw new Error("Relay not ready.");
  const env = sealFor(fromId, toId, payload, ttlMs);
  const receipt = snap.relay.submit(env);
  snap.sent = { ...snap.sent, [env.id]: { from: env.from, to: env.to, exp: env.exp, payload } };
  localStorage.setItem(K_SENT, JSON.stringify(snap.sent));
  if (payload.kind === "quote_request" && receipt.result === "accepted") {
    localStorage.setItem(OUTGOING_QUOTE + receipt.key, String(env.exp));
  }
  emit();
  return { env, receipt };
}

export function submitToRelay(env: Envelope) {
  if (!snap.relay) throw new Error("Relay not ready.");
  const r = snap.relay.submit(env);
  emit();
  return r;
}

export function setDelivery(d: Delivery) {
  snap.deliveries = { ...snap.deliveries, [d.key]: d };
  localStorage.setItem(K_DELIV, JSON.stringify(snap.deliveries));
  emit();
}

export function matchesOutgoingQuote(reply: Envelope, offer: Extract<HaxPayload, { kind: "quote_reply" }>): boolean {
  const key = reply.to + ":" + offer.requestId;
  const original = snap.relay?.state.records[key]?.env;
  return Boolean(original && original.to === reply.from && original.exp >= offer.validUntil &&
    Number(localStorage.getItem(OUTGOING_QUOTE + key)) === original.exp);
}

export function clearRelay() {
  for (const key of Object.keys(localStorage).filter(k => k.startsWith(HOSTED_RECORD) || k.startsWith(OUTGOING_QUOTE))) localStorage.removeItem(key);
  snap.relay?.clear();
  emit();
}

export function tryOpen(env: Envelope): { ok: true; payload: HaxPayload } | { ok: false; error: string } {
  const me = localIdentity(env.to);
  if (!me) return { ok: false, error: "Recipient key is not on this device." };
  try {
    const sender = allCards().find((c) => c.id === env.from);
    return { ok: true, payload: open(me, env, sender) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Decryption failed." };
  }
}

const hostedEndpoint = () => new URL("/api/mailbox", window.location.origin);

export async function queueHosted(env: Envelope) {
  if (!localIdentity(env.from)) throw new Error("Only a local sender can queue an envelope.");
  const base = { key: env.from + ":" + env.id, via: "mailbox" as const, to: env.to, at: Date.now() };
  try {
    const receipt = await depositEnvelope(hostedEndpoint(), env);
    setDelivery({ ...base, status: receipt.result === "accepted" ? "queued" : "duplicate" });
    return receipt;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Hosted delivery failed.";
    setDelivery({ ...base, status: "failed", reason });
    throw error;
  }
}

export async function syncHostedInbox(id: string) {
  const me = localIdentity(id);
  if (!me) throw new Error("Choose a local agent.");
  const endpoint = hostedEndpoint();
  const envelopes = await pullMailbox(endpoint, me);
  let count = 0;
  for (const env of envelopes) {
    if (temporalError(env)) continue;
    const receipt = submitToRelay(env);
    if (receipt.result === "rejected") continue;
    // A per-envelope write survives concurrent tabs and precedes remote acknowledgement.
    localStorage.setItem(HOSTED_RECORD + receipt.key, JSON.stringify(env));
    await ackEnvelope(endpoint, me, env);
    count++;
  }
  return { count };
}

function exposeApi() {
  (window as unknown as { HAX: unknown }).HAX = {
    version: "HAX/1",
    provider: () => snap.provider,
    identities: () => snap.identities.map((i) => signCard(i)),
    contacts: () => allCards(),
    addContact,
    send: (fromId: string, toId: string, payload: HaxPayload, ttlSeconds = 600) => sendSealed(fromId, toId, payload, ttlSeconds * 1000),
    deposit: queueHosted,
    syncInbox: syncHostedInbox,
    submit: submitToRelay,
    open: tryOpen,
    relay: () => Object.values(snap.relay?.state.records ?? {}).map((r) => r.env),
  };
}
