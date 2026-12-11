/** HAX-native fixed-price work. No escrow, token/channel, enclave or profitability claim. */
import { z } from "zod";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { WorkerCard } from "./worker-manifest-core.js";
export const SERVICE_POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  SERVICE_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  SERVICE_SOL = "So11111111111111111111111111111111111111112";
const atoms = z.string().regex(/^(0|[1-9]\d{0,19})$/),
  positive = atoms.refine(
    (s) => BigInt(s) > 0n && BigInt(s) <= 18446744073709551615n,
  ),
  hash = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().regex(/^[a-f0-9]{20}$/),
  job = z.string().regex(/^[a-f0-9]{32}$/),
  time = z.number().int().nonnegative().safe(),
  wallet = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
  signature = z
    .string()
    .min(80)
    .max(90)
    .regex(/^[1-9A-HJ-NP-Za-km-z]+$/);
const cardSchema = z
  .object({
    v: z.literal(2),
    name: z.string().min(1).max(40),
    id,
    sig: z.string().max(64),
    kem: z.string().max(1600),
    issued: time,
    cardSig: z.string().max(90),
  })
  .strict();
export const serviceManifestSchema = z
  .object({
    kind: z.literal("hax_service_manifest_v1"),
    card: cardSchema,
    service: z.literal("meteora_pretrade"),
    serviceVersion: z.literal(1),
    network: z.literal("solana-mainnet"),
    mint: z.literal(SERVICE_USDC),
    decimals: z.literal(6),
    payout: wallet,
    feeAtoms: positive,
    pool: z.literal(SERVICE_POOL),
    direction: z.literal("SOL_TO_USDC"),
    maxAmountAtoms: positive.refine((s) => BigInt(s) <= 1000000000n),
    maxSlippageBps: z.number().int().min(1).max(100),
    issuedAt: time,
    expiresAt: time,
    signature: z.string().max(90),
  })
  .strict();
export type ServiceManifest = z.infer<typeof serviceManifestSchema>;
export const serviceTermsSchema = z
  .object({
    pool: z.literal(SERVICE_POOL),
    direction: z.literal("SOL_TO_USDC"),
    amountAtoms: positive.refine((s) => BigInt(s) <= 1000000000n),
    slippageBps: z.number().int().min(1).max(100),
    minOutAtoms: atoms,
    maxImpactBps: z.number().int().min(0).max(200),
    maxFeeAtoms: atoms,
  })
  .strict();
export type ServiceTerms = z.infer<typeof serviceTermsSchema>;
const binding = {
  customer: id,
  provider: id,
  jobId: job,
  service: z.literal("meteora_pretrade"),
  manifestHash: hash,
  termsHash: hash,
  feeAtoms: positive,
};
export const serviceRequestSchema = z
  .object({
    kind: z.literal("hax_service_request_v1"),
    ...binding,
    terms: serviceTermsSchema,
    payer: wallet,
    customerKey: z.string().max(64),
    issuedAt: time,
    expiresAt: time,
    signature: z.string().max(90),
  })
  .strict();
export type ServiceRequest = z.infer<typeof serviceRequestSchema>;
export const serviceInvoiceSchema = z
  .object({
    kind: z.literal("hax_service_invoice_v1"),
    ...binding,
    requestId: job,
    payer: wallet,
    payout: wallet,
    mint: z.literal(SERVICE_USDC),
    network: z.literal("solana-mainnet"),
    decimals: z.literal(6),
    reference: hash,
    issuedAt: time,
    expiresAt: time,
    signature: z.string().max(90),
  })
  .strict();
export type ServiceInvoice = z.infer<typeof serviceInvoiceSchema>;
export const serviceProofSchema = z
  .object({
    kind: z.literal("hax_service_payment_v1"),
    ...binding,
    invoiceHash: hash,
    signature,
    submittedAt: time,
  })
  .strict();
export const serviceStatusSchema = z
  .object({
    kind: z.literal("hax_service_status_v1"),
    ...binding,
    invoiceHash: hash,
  })
  .strict();
export const serviceResultSchema = z
  .object({
    kind: z.literal("hax_service_result_v1"),
    ...binding,
    invoiceHash: hash,
    paymentSignature: signature,
    state: z.enum(["delivered", "failed", "refund_due"]),
    observedAt: time,
    slot: time,
    estimateInAtoms: atoms,
    estimateOutAtoms: atoms,
    minOutAtoms: atoms,
    feeEstimateAtoms: atoms,
    feeMint: z.enum([SERVICE_SOL, SERVICE_USDC]),
    priceImpactPct: z.string().regex(/^\d{1,3}(\.\d{1,18})?$/),
    limitsPassed: z.boolean(),
    error: z.enum([
      "none",
      "unavailable",
      "stale",
      "liquidity",
      "analysis_failed",
      "payment_expired",
    ]),
    assumptions: z.literal(
      "confirmed-bank indicative exact-in; no execution authorization",
    ),
  })
  .strict();
export type ServiceResult = z.infer<typeof serviceResultSchema>;
export type ServiceProof = z.infer<typeof serviceProofSchema>;
export const serviceNoticeSchema = z
  .object({
    kind: z.literal("hax_service_notice_v1"),
    ...binding,
    invoiceHash: hash,
    sequence: time,
    state: z.enum([
      "awaiting_payment",
      "payment_rejected",
      "paid",
      "running",
      "refund_due",
    ]),
    error: z.enum(["none", "payment_unverified", "analysis_failed"]),
  })
  .strict();
export type ServiceNotice = z.infer<typeof serviceNoticeSchema>;
export type ServiceMessage =
  | ServiceNotice
  | ServiceRequest
  | ServiceInvoice
  | ServiceProof
  | z.infer<typeof serviceStatusSchema>
  | ServiceResult;
export function serviceMessage(raw: unknown): ServiceMessage {
  return z
    .discriminatedUnion("kind", [
      serviceRequestSchema,
      serviceInvoiceSchema,
      serviceProofSchema,
      serviceStatusSchema,
      serviceResultSchema,
      serviceNoticeSchema,
    ])
    .parse(raw);
}
// Recursive sorted canonical JSON makes signatures independent of JSON object key order.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map(
        (k) =>
          JSON.stringify(k) +
          ":" +
          canonical((v as Record<string, unknown>)[k]),
      )
      .join(",")}}`;
  return JSON.stringify(v);
}
export function serviceHash(v: unknown): string {
  return [...sha256(new TextEncoder().encode(canonical(v)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
const bytes = (v: unknown) =>
  sha256(new TextEncoder().encode(canonical(["HAX-SERVICE/1", v])));
const decode = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const encode = (b: Uint8Array) => btoa(String.fromCharCode(...b));
export function signService<T extends object>(
  v: T,
  secret: string,
): T & { signature: string } {
  return { ...v, signature: encode(ed25519.sign(bytes(v), decode(secret))) };
}
export function verifyServiceSignature(v: { signature: string }, key: string) {
  const { signature, ...body } = v;
  if (!ed25519.verify(decode(signature), bytes(body), decode(key)))
    throw Error("Service signature mismatch.");
}
export function verifyServiceManifest(
  raw: unknown,
  verifyCard: (c: WorkerCard) => unknown,
  now = Date.now(),
): ServiceManifest {
  const m = serviceManifestSchema.parse(raw);
  verifyCard(m.card);
  verifyServiceSignature(m, m.card.sig);
  if (
    m.issuedAt > now + 2000 ||
    m.expiresAt <= now ||
    m.expiresAt <= m.issuedAt ||
    m.expiresAt - m.issuedAt > 7 * 86400000
  )
    throw Error("Service manifest expired or invalid.");
  return m;
}
export function bindRequest(
  raw: unknown,
  m: ServiceManifest,
  now = Date.now(),
): ServiceRequest {
  const r = serviceRequestSchema.parse(raw);
  verifyServiceSignature(r, r.customerKey);
  const customerId = [
    ...sha256(
      new Uint8Array([
        ...new TextEncoder().encode("HAX-ID"),
        ...decode(r.customerKey),
      ]),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 20);
  if (customerId !== r.customer)
    throw Error("Request signing identity mismatch.");
  if (
    r.provider !== m.card.id ||
    r.manifestHash !== serviceHash(m) ||
    r.termsHash !== serviceHash(r.terms) ||
    r.feeAtoms !== m.feeAtoms ||
    BigInt(r.terms.amountAtoms) > BigInt(m.maxAmountAtoms) ||
    r.terms.slippageBps > m.maxSlippageBps ||
    r.issuedAt > now + 2000 ||
    r.expiresAt <= now ||
    r.expiresAt - r.issuedAt > 86400000 ||
    r.expiresAt > m.expiresAt
  )
    throw Error("Request does not match approved service manifest or limits.");
  return r;
}
/** Payment servers need the signed invoice, never the private trade request.
 * Request/terms binding stays with the customer and selected provider. */
export function bindPaymentInvoice(
  raw: unknown,
  m: ServiceManifest,
  now = Date.now(),
): ServiceInvoice {
  const i = serviceInvoiceSchema.parse(raw);
  verifyServiceSignature(i, m.card.sig);
  if (
    i.provider !== m.card.id ||
    i.service !== m.service ||
    i.manifestHash !== serviceHash(m) ||
    i.feeAtoms !== m.feeAtoms ||
    i.payout !== m.payout ||
    i.mint !== m.mint ||
    i.network !== m.network ||
    i.decimals !== m.decimals ||
    i.reference !==
      serviceHash([
        "HAX-SERVICE-PAYMENT/1",
        i.customer,
        i.provider,
        i.jobId,
        i.manifestHash,
        i.termsHash,
        i.requestId,
      ]) ||
    i.issuedAt < m.issuedAt - 2000 ||
    i.issuedAt > now + 2000 ||
    i.expiresAt <= now ||
    i.expiresAt <= i.issuedAt ||
    i.expiresAt > m.expiresAt ||
    i.expiresAt - i.issuedAt > 600000
  )
    throw Error("Invoice expired or changed.");
  return i;
}
export function bindInvoice(
  raw: unknown,
  r: ServiceRequest,
  m: ServiceManifest,
  requestId: string,
  now = Date.now(),
): ServiceInvoice {
  const i = serviceInvoiceSchema.parse(raw);
  verifyServiceSignature(i, m.card.sig);
  for (const k of [
    "customer",
    "provider",
    "jobId",
    "service",
    "manifestHash",
    "termsHash",
    "feeAtoms",
    "payer",
  ] as const)
    if (i[k] !== r[k]) throw Error("Invoice binding mismatch.");
  if (
    i.requestId !== requestId ||
    i.payout !== m.payout ||
    i.mint !== m.mint ||
    i.reference !==
      serviceHash([
        "HAX-SERVICE-PAYMENT/1",
        i.customer,
        i.provider,
        i.jobId,
        i.manifestHash,
        i.termsHash,
        requestId,
      ]) ||
    i.issuedAt < r.issuedAt - 2000 ||
    i.issuedAt > now + 2000 ||
    i.expiresAt <= now ||
    i.expiresAt <= i.issuedAt ||
    i.expiresAt > r.expiresAt ||
    i.expiresAt > m.expiresAt ||
    i.expiresAt - i.issuedAt > 600000
  )
    throw Error("Invoice expired or changed.");
  return i;
}
export function bindProof(raw: unknown, i: ServiceInvoice): ServiceProof {
  const p = serviceProofSchema.parse(raw);
  for (const k of [
    "customer",
    "provider",
    "jobId",
    "service",
    "manifestHash",
    "termsHash",
    "feeAtoms",
  ] as const)
    if (p[k] !== i[k]) throw Error("Payment proof binding mismatch.");
  if (p.invoiceHash !== serviceHash(i) || p.submittedAt < i.issuedAt - 2000)
    throw Error("Payment proof unbound.");
  return p;
}
export function bindResult(
  raw: unknown,
  r: ServiceRequest,
  i: ServiceInvoice,
): ServiceResult {
  const s = serviceResultSchema.parse(raw);
  for (const k of [
    "customer",
    "provider",
    "jobId",
    "service",
    "manifestHash",
    "termsHash",
    "feeAtoms",
  ] as const)
    if (s[k] !== r[k]) throw Error("Result binding mismatch.");
  if (
    s.invoiceHash !== serviceHash(i) ||
    (s.state === "delivered" &&
      (s.estimateInAtoms !== r.terms.amountAtoms ||
        s.error !== "none" ||
        s.limitsPassed !== limitsPass(r.terms, s)))
  )
    throw Error("Result does not match requested analysis.");
  return s;
}
export function limitsPass(
  t: ServiceTerms,
  q: Pick<ServiceResult, "minOutAtoms" | "feeEstimateAtoms" | "priceImpactPct">,
): boolean {
  const [a, b = ""] = q.priceImpactPct.split(".");
  const impact = BigInt(a!) * 10n ** 18n + BigInt(b.padEnd(18, "0"));
  return (
    BigInt(q.minOutAtoms) >= BigInt(t.minOutAtoms) &&
    BigInt(q.feeEstimateAtoms) <= BigInt(t.maxFeeAtoms) &&
    impact * 100n <= BigInt(t.maxImpactBps) * 10n ** 18n
  );
}
export const serviceText = (m: ServiceMessage) => ({
  kind: "text" as const,
  body: canonical(m),
});
export function parseServiceText(p: {
  kind: string;
  body?: string;
}): ServiceMessage {
  if (p.kind !== "text" || !p.body || p.body.length > 16000)
    throw Error("Invalid private service message.");
  return serviceMessage(JSON.parse(p.body));
}
