/** Signed health text carries no trade terms. Queue receipts never establish health. */
import { z } from "zod";
import { serviceHash, verifyServiceSignature, type ServiceManifest } from "./service-wire.js";
// Structural text envelope keeps the shared core independent of browser crypto modules.
type Envelope = {
  v: 1;
  id: string;
  from: string;
  fromSig: string;
  to: string;
  ts: number;
  exp: number;
  kem: string;
  nonce: string;
  ct: string;
  sig: string;
};
const key = z.string().min(40).max(64),
  id = z.string().regex(/^[a-f0-9]{20}$/),
  token = z.string().regex(/^[a-f0-9]{32}$/),
  time = z.number().int().nonnegative().safe();
const fields = {
  jobId: token,
  nonce: token,
  customer: id,
  customerKey: key,
  provider: id,
  providerKey: key,
  manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
  service: z.literal("meteora_pretrade"),
  issuedAt: time,
  expiresAt: time,
  signature: z.string().max(90),
};
export const serviceProbeSchema = z
  .object({ kind: z.literal("hax_service_probe_v1"), ...fields })
  .strict();
export const serviceHealthSchema = z
  .object({
    kind: z.literal("hax_service_health_v1"),
    ...fields,
    requestId: token,
    respondedAt: time,
  })
  .strict();
export type ServiceProbe = z.infer<typeof serviceProbeSchema>;
export type ServiceHealth = z.infer<typeof serviceHealthSchema>;
export type SavedProbe = {
  manifest: ServiceManifest;
  request: ServiceProbe;
  envelope: Envelope;
  dispatchedAt?: number;
  receivedAt?: number;
  response?: ServiceHealth;
};
export function bindServiceProbe(
  raw: unknown,
  m: ServiceManifest,
  customer: { id: string; sig: string },
  now = Date.now(),
): ServiceProbe {
  const p = serviceProbeSchema.parse(raw);
  verifyServiceSignature(p, customer.sig);
  if (
    p.customer !== customer.id ||
    p.customerKey !== customer.sig ||
    p.provider !== m.card.id ||
    p.providerKey !== m.card.sig ||
    p.manifestHash !== serviceHash(m) ||
    p.service !== m.service ||
    p.issuedAt > now + 2000 ||
    p.issuedAt < now - 60000 ||
    p.expiresAt <= now ||
    p.expiresAt <= p.issuedAt ||
    p.expiresAt - p.issuedAt > 60000 ||
    p.expiresAt > m.expiresAt
  )
    throw Error("Expired or unbound service probe.");
  return p;
}
export function bindServiceHealth(
  raw: unknown,
  saved: SavedProbe,
  now = Date.now(),
): ServiceHealth {
  const r = serviceHealthSchema.parse(raw),
    p = saved.request;
  verifyServiceSignature(r, saved.manifest.card.sig);
  for (const k of [
    "jobId",
    "nonce",
    "customer",
    "customerKey",
    "provider",
    "providerKey",
    "manifestHash",
    "service",
    "issuedAt",
    "expiresAt",
  ] as const)
    if (r[k] !== p[k]) throw Error("Health response binding mismatch.");
  if (
    r.requestId !== saved.envelope.id ||
    r.expiresAt <= now ||
    r.respondedAt < p.issuedAt - 2000 ||
    r.respondedAt > now + 2000 ||
    r.respondedAt >= r.expiresAt ||
    saved.dispatchedAt === undefined ||
    saved.dispatchedAt > now
  )
    throw Error("Expired or uncorrelated health response.");
  return r;
}
export function probeState(p: SavedProbe | undefined, now = Date.now()) {
  if (!p) return "unknown";
  if (p.receivedAt && now - p.receivedAt <= 120000) return "responsive recently";
  return now >= p.request.expiresAt ? "timed out" : "checking";
}

