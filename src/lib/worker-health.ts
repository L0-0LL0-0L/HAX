import { workerHealthRequest, isWorkerHealthRequest } from "./worker-wire";
import { open, verifyEnvelope, type Envelope, type Identity } from "./hax-crypto";
import { verifyManifest, type Manifest } from "./worker-manifest";
export const HEALTH_TTL = 60_000;
export const healthRequest = workerHealthRequest;
export type HealthReply = { kind: "worker_health_v1"; queryId: string; capability: "quote" | "paper"; observedAt: number };
export type Probe = { manifest: Manifest; request: Envelope; dispatchedAt?: number };
export const healthBody = isWorkerHealthRequest;
export function validProbe(raw:unknown):raw is Probe {
  try {const p=raw as Probe,q=p.request,m=verifyManifest(p.manifest,Math.min(Date.now(),p.manifest.expiresAt-1));return (p.dispatchedAt===undefined||Number.isSafeInteger(p.dispatchedAt)&&p.dispatchedAt>=q.ts&&p.dispatchedAt<q.exp)&&!!q&&verifyEnvelope(q)&&q.v===1&&/^[a-f0-9]{32}$/.test(q.id)&&q.to===m.card.id&&Number.isSafeInteger(q.ts)&&Number.isSafeInteger(q.exp)&&q.exp>q.ts&&q.exp-q.ts<=HEALTH_TTL;}catch{return false;}
}
export function evaluateProbe(probe: Probe, sender: Identity, inbox: Array<Envelope | {env: Envelope; acceptedAt: number}>, now = Date.now()): { state: "checking" | "responsive recently" | "timed out"; observedAt?: number; latencyMs?: number } {
  if(!validProbe(probe))return {state:"timed out"};
  const q = probe.request;
  const fallback = { state: (now >= q.exp ? "timed out" : "checking") as "checking" | "timed out" };
  try {
    const m = verifyManifest(probe.manifest, now);
    if (!verifyEnvelope(q) || q.from !== sender.id || q.fromSig !== sender.sig || q.to !== m.card.id || q.exp - q.ts > HEALTH_TTL || q.exp <= q.ts) return fallback;
    const replies = new Map<string, { reply: HealthReply; receivedAt?: number }>();
    for (const record of inbox) {
      const env="env" in record?record.env:record, receivedAt="env" in record?record.acceptedAt:undefined;
      if (env.from !== m.card.id || env.fromSig !== m.card.sig || env.to !== sender.id || env.exp > q.exp) continue;
      try {
        const p = open(sender, env, m.card, now);
        if (p.kind !== "text") continue;
        const r = JSON.parse(p.body) as HealthReply;
        if (r.kind !== "worker_health_v1" || r.queryId !== q.id || r.capability !== m.capability || !Number.isSafeInteger(r.observedAt) || r.observedAt < q.ts - 2000 || r.observedAt > now + 2000 || now - r.observedAt >= HEALTH_TTL || env.ts < q.ts - 2000 || env.exp > r.observedAt + HEALTH_TTL) continue;
        const key=JSON.stringify([r.kind,r.queryId,r.capability,r.observedAt]);
        const previous=replies.get(key);
        replies.set(key,{reply:r,...(receivedAt!==undefined?{receivedAt:Math.min(previous?.receivedAt??receivedAt,receivedAt)}:previous?.receivedAt!==undefined?{receivedAt:previous.receivedAt}:{})});
      } catch { /* Untrusted, expired or unrelated ciphertext is not health evidence. */ }
    }
    if (replies.size !== 1) return fallback;
    const r = replies.values().next().value!;
    return { state: "responsive recently", observedAt: r.reply.observedAt, ...(r.receivedAt!==undefined?{latencyMs:Math.max(0,r.receivedAt-(probe.dispatchedAt??q.ts))}:{}) };
  } catch { return fallback; }
}
