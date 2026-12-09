// Live transport: direct WebRTC data channel between two browsers, paired by copy/paste invite + answer.
// Only signed public cards, sealed envelopes and receipts cross the channel.
import { parseEnvelope, verifyCard, type Envelope, type SignedCard } from "./hax-crypto";
import { addContact, emit, getSnap, setDelivery, signedCardFor, submitToRelay } from "./hax-store";

export type LinkStatus = "idle" | "creating" | "awaiting-answer" | "answer-ready" | "connecting" | "open" | "closed" | "failed";
export type LinkState = { role: "host" | "guest" | null; status: LinkStatus; localId: string | null; invite: string; answer: string; peer: SignedCard | null; error: string; log: string[] };

export const link: LinkState = { role: null, status: "idle", localId: null, invite: "", answer: "", peer: null, error: "", log: [] };
let pc: RTCPeerConnection | null = null;
let ch: RTCDataChannel | null = null;

const set = (p: Partial<LinkState>) => {
  Object.assign(link, p);
  emit();
};
const note = (m: string) => set({ log: [`${new Date().toLocaleTimeString()} ${m}`, ...link.log].slice(0, 30) });

type Blob = { t: "hax-invite" | "hax-answer"; v: 1; sdp: string; card: SignedCard };
const encode = (b: Blob) => btoa(unescape(encodeURIComponent(JSON.stringify(b))));
function decode(text: string, t: Blob["t"]): Blob {
  let b: Blob;
  try {
    b = JSON.parse(decodeURIComponent(escape(atob(text.trim())))) as Blob;
  } catch {
    throw new Error("That text is not a HAX pairing code.");
  }
  if (b.t !== t || b.v !== 1 || typeof b.sdp !== "string") throw new Error(t === "hax-invite" ? "Paste an invite here, not an answer." : "Paste the answer here, not an invite.");
  verifyCard(b.card);
  return b;
}

function newPc(stun: boolean) {
  close(false);
  pc = new RTCPeerConnection({ iceServers: stun ? [{ urls: "stun:stun.l.google.com:19302" }] : [] });
  pc.onconnectionstatechange = () => {
    const s = pc?.connectionState;
    if (s) note(`connection ${s}`);
    if (s === "failed") set({ status: "failed", error: "Connection failed. Both browsers must reach each other directly (same machine or network, or enable public STUN)." });
    if (s === "disconnected" || s === "closed") set({ status: "closed" });
  };
  return pc;
}

const gathered = (p: RTCPeerConnection) =>
  new Promise<void>((res) => {
    if (p.iceGatheringState === "complete") return res();
    const t = setTimeout(res, 4000);
    p.addEventListener("icegatheringstatechange", () => {
      if (p.iceGatheringState === "complete") {
        clearTimeout(t);
        res();
      }
    });
  });

function wire(c: RTCDataChannel) {
  ch = c;
  c.onopen = () => {
    set({ status: "open", error: "" });
    note("data channel open");
    const me = link.localId ? signedCardFor(link.localId) : null;
    if (me) c.send(JSON.stringify({ t: "hello", card: me }));
  };
  c.onclose = () => {
    set({ status: "closed" });
    note("data channel closed");
  };
  c.onmessage = (ev) => {
    try {
      const f = JSON.parse(String(ev.data)) as { t: string; card?: SignedCard; env?: Envelope; key?: string; result?: string; reason?: string };
      if (f.t === "hello" && f.card) {
        const card = verifyCard(f.card);
        if (link.peer && card.id !== link.peer.id) throw new Error("Peer presented a different identity than in pairing.");
        addContact(card);
        set({ peer: card });
      } else if (f.t === "env" && f.env) {
        const env = parseEnvelope(JSON.stringify(f.env));
        const r = submitToRelay(env);
        note(`received ${env.id.slice(0, 8)} → ${r.result}`);
        c.send(JSON.stringify({ t: "ack", key: r.key, result: r.result, reason: r.reason }));
      } else if (f.t === "ack" && f.key) {
        const prev = getSnap().deliveries[f.key];
        setDelivery({ key: f.key, via: "link", to: prev?.to ?? "", status: (f.result as "accepted") ?? "failed", ...(f.reason ? { reason: f.reason } : {}), at: Date.now() });
        note(`peer receipt ${f.key.split(":")[1]?.slice(0, 8)} → ${f.result}`);
      }
    } catch (e) {
      note(`ignored frame: ${e instanceof Error ? e.message : "invalid"}`);
    }
  };
}

function absorbCard(card: SignedCard) {
  addContact(card);
  set({ peer: card });
}

export async function createInvite(localId: string, stun: boolean) {
  try {
    const card = signedCardFor(localId);
    if (!card) throw new Error("Pick a local agent.");
    set({ role: "host", status: "creating", localId, invite: "", answer: "", peer: null, error: "" });
    const p = newPc(stun);
    wire(p.createDataChannel("hax", { ordered: true }));
    await p.setLocalDescription(await p.createOffer());
    await gathered(p);
    set({ status: "awaiting-answer", invite: encode({ t: "hax-invite", v: 1, sdp: p.localDescription?.sdp ?? "", card }) });
    note("invite created");
  } catch (e) {
    set({ status: "failed", error: e instanceof Error ? e.message : "Could not create invite." });
  }
}

export async function acceptInvite(localId: string, text: string, stun: boolean) {
  try {
    const card = signedCardFor(localId);
    if (!card) throw new Error("Pick a local agent.");
    const b = decode(text, "hax-invite");
    if (b.card.id === localId) throw new Error("This invite is from the same identity.");
    set({ role: "guest", status: "creating", localId, invite: "", answer: "", error: "" });
    absorbCard(b.card);
    const p = newPc(stun);
    p.ondatachannel = (ev) => wire(ev.channel);
    await p.setRemoteDescription({ type: "offer", sdp: b.sdp });
    await p.setLocalDescription(await p.createAnswer());
    await gathered(p);
    set({ status: "answer-ready", answer: encode({ t: "hax-answer", v: 1, sdp: p.localDescription?.sdp ?? "", card }) });
    note(`invite from ${b.card.name} verified; answer ready`);
  } catch (e) {
    set({ status: "failed", error: e instanceof Error ? e.message : "Could not accept invite." });
  }
}

export async function applyAnswer(text: string) {
  try {
    if (!pc || link.role !== "host") throw new Error("Create an invite first.");
    const b = decode(text, "hax-answer");
    absorbCard(b.card);
    set({ status: "connecting", error: "" });
    await pc.setRemoteDescription({ type: "answer", sdp: b.sdp });
    note(`answer from ${b.card.name} verified; connecting`);
  } catch (e) {
    set({ status: "failed", error: e instanceof Error ? e.message : "Could not apply answer." });
  }
}

export function canSendTo(id: string) {
  return link.status === "open" && ch?.readyState === "open" && link.peer?.id === id;
}

export function sendOverLink(env: Envelope): string | null {
  if (!canSendTo(env.to) || !ch) return "No open live link to this agent.";
  ch.send(JSON.stringify({ t: "env", env }));
  setDelivery({ key: `${env.from}:${env.id}`, via: "link", to: env.to, status: "sent", at: Date.now() });
  note(`sent ${env.id.slice(0, 8)}`);
  return null;
}

export function close(update = true) {
  ch?.close();
  pc?.close();
  ch = null;
  pc = null;
  if (update) set({ status: "closed", role: null, invite: "", answer: "" });
}
