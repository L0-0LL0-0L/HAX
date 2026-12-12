import { Buffer } from "buffer";
import type { Envelope } from "./hax-crypto";
import type { TradeWallet } from "./trade-wallet";
import { signatureText } from "./mainnet-trade";
import { approvedService } from "./service-manifest";
import {
  SERVICE_REGISTRY_KEY,
  emptyRegistry,
  importProvider,
  approveProvider,
  recordCompletion,
  type ServiceRegistry,
} from "./service-registry";
import type { SavedProbe } from "./service-health";
export const SERVICE_PROBES_KEY = "hax.private-work.probes.v1";
export function loadProviderRegistry(
  store: Pick<Storage, "getItem">,
  customer: string,
): ServiceRegistry {
  const all = JSON.parse(store.getItem(SERVICE_REGISTRY_KEY) || "{}");
  if (all[customer]) {
    const registry = all[customer] as ServiceRegistry;
    if (!Array.isArray(registry.entries) || registry.entries.length > 36)
      throw Error("Saved provider registry unreadable.");
    for (const e of registry.entries)
      approvedService(e.manifest, Math.min(Date.now(), e.manifest.expiresAt - 1));
    for (const j of loadServiceJobs(store).filter((j) => j.request.customer === customer)) {
      if (!registry.entries.some((e) => serviceHash(e.manifest) === j.request.manifestHash))
        registry.entries.push({ manifest: j.manifest, approved: false, observations: [] });
    }
    return registry;
  }
  let registry = emptyRegistry();
  const old = JSON.parse(store.getItem(SERVICE_APPROVALS_KEY) || "{}")[customer];
  for (const j of loadServiceJobs(store).filter((j) => j.request.customer === customer)) {
    registry = importProvider(registry, j.manifest);
    if (old === serviceHash(j.manifest)) registry = approveProvider(registry, old);
  }
  return registry;
}
export function saveProviderRegistry(
  store: Pick<Storage, "getItem" | "setItem">,
  customer: string,
  registry: ServiceRegistry,
) {
  const all = JSON.parse(store.getItem(SERVICE_REGISTRY_KEY) || "{}");
  all[customer] = registry;
  store.setItem(SERVICE_REGISTRY_KEY, JSON.stringify(all));
}
export function loadServiceProbes(store: Pick<Storage, "getItem">, customer: string): SavedProbe[] {
  const all = JSON.parse(store.getItem(SERVICE_PROBES_KEY) || "{}");
  return all[customer] || [];
}
export function saveServiceProbe(
  store: Pick<Storage, "getItem" | "setItem">,
  customer: string,
  probe: SavedProbe,
) {
  const all = JSON.parse(store.getItem(SERVICE_PROBES_KEY) || "{}");
  const probes = loadServiceProbes(store, customer);
  if (
    !probes.some((p) => p.request.jobId === probe.request.jobId) &&
    probes.length >= 32 &&
    probes.every((p) => !p.response && p.request.expiresAt > Date.now())
  )
    throw Error("Resolve or expire saved probes before new health checks.");
  all[customer] = [probe, ...probes.filter((p) => p.request.jobId !== probe.request.jobId)].slice(
    0,
    32,
  );
  store.setItem(SERVICE_PROBES_KEY, JSON.stringify(all));
}
export function observeServiceJob(
  registry: ServiceRegistry,
  j: CustomerJob,
  receivedAt: number,
): ServiceRegistry {
  if (
    !j.invoice ||
    !j.result ||
    !j.paymentSignature ||
    j.receivedAt === undefined ||
    j.dispatchedAt === undefined
  )
    return registry;
  bindInvoice(
    j.invoice,
    j.request,
    j.manifest,
    j.envelope.id,
    Math.min(receivedAt, j.invoice.expiresAt - 1),
  );
  bindResult(j.result, j.request, j.invoice);
  if (j.result.paymentSignature !== j.paymentSignature)
    throw Error("Result payment signature mismatch.");
  return {
    ...registry,
    entries: registry.entries.map((e) =>
      serviceHash(e.manifest) === j.request.manifestHash
        ? recordCompletion(e, {
            jobId: j.request.jobId,
            outcome: j.result!.state,
            receivedAt,
            elapsedMs: Math.max(0, receivedAt - (j.dispatchedAt ?? j.envelope.ts)),
          })
        : e,
    ),
  };
}
import {
  bindInvoice,
  bindRequest,
  bindResult,
  serviceHash,
  parseServiceText,
  type ServiceManifest,
  type ServiceRequest,
  type ServiceInvoice,
  type ServiceResult,
  type ServiceNotice,
} from "./service-wire";
import { decodeTransaction, validateServicePayment, type PaymentPreview } from "./service-payment";
export const SERVICE_JOBS_KEY = "hax.private-work.jobs.v1",
  SERVICE_APPROVALS_KEY = "hax.private-work.approvals.v1",
  SERVICE_PENDING_KEY = "hax.private-work.pending.v1";
export type CustomerJob = {
  dispatchedAt?: number;
  receivedAt?: number;
  manifest: ServiceManifest;
  request: ServiceRequest;
  envelope: Envelope;
  invoice?: ServiceInvoice;
  result?: ServiceResult;
  notice?: ServiceNotice;
  proof?: Envelope;
  proofBody?: import("./service-wire").ServiceProof;
  statusRequest?: Envelope;
  paymentSignature?: string;
};
export type PendingPayment = {
  jobId: string;
  customer: string;
  preview: PaymentPreview;
  signedTransaction: string;
  signature: string;
  signedAt: number;
  state: "pending" | "confirmed" | "finalized" | "failed" | "expired";
};
export function loadServiceJobs(store: Pick<Storage, "getItem">): CustomerJob[] {
  const raw = JSON.parse(store.getItem(SERVICE_JOBS_KEY) || "[]");
  if (!Array.isArray(raw) || raw.length > 20)
    throw Error("Saved private jobs unreadable. Resolve payments before new work.");
  for (const j of raw) {
    const m = approvedService(j.manifest, Math.min(Date.now(), j.manifest.expiresAt - 1));
    bindRequest(j.request, m, Math.min(Date.now(), j.request.expiresAt - 1));
    if (j.invoice)
      bindInvoice(
        j.invoice,
        j.request,
        m,
        j.envelope.id,
        Math.min(Date.now(), j.invoice.expiresAt - 1),
      );
    if (j.result) bindResult(j.result, j.request, j.invoice);
  }
  return raw;
}
export function saveServiceJob(store: Pick<Storage, "getItem" | "setItem">, j: CustomerJob) {
  const jobs = loadServiceJobs(store);
  const previous = jobs.find((x) => x.request.jobId === j.request.jobId);
  if (
    previous &&
    (serviceHash(previous.request) !== serviceHash(j.request) ||
      previous.envelope.sig !== j.envelope.sig ||
      (previous.invoice && serviceHash(previous.invoice) !== serviceHash(j.invoice)) ||
      (previous.result && serviceHash(previous.result) !== serviceHash(j.result)) ||
      (previous.paymentSignature && previous.paymentSignature !== j.paymentSignature))
  )
    throw Error(
      "Original private job, invoice or payment cannot change. Refresh original-provider recovery.",
    );
  if (!jobs.some((x) => x.request.jobId === j.request.jobId) && jobs.length >= 20)
    throw Error("Private work storage full. Export completed records before new work.");
  store.setItem(
    SERVICE_JOBS_KEY,
    JSON.stringify([j, ...jobs.filter((x) => x.request.jobId !== j.request.jobId)]),
  );
  if (loadServiceJobs(store)[0]?.envelope.sig !== j.envelope.sig)
    throw Error("Could not durably save private request.");
}
export function loadServicePending(store: Pick<Storage, "getItem">): PendingPayment | null {
  const raw = store.getItem(SERVICE_PENDING_KEY);
  if (!raw) return null;
  const p = JSON.parse(raw) as PendingPayment;
  if (
    !p.preview?.invoice ||
    !Number.isSafeInteger(p.signedAt) ||
    p.signedAt < p.preview.invoice.issuedAt - 2000 ||
    p.signedAt > p.preview.invoice.expiresAt ||
    !p.signature ||
    !p.signedTransaction ||
    p.customer !== p.preview.invoice.customer ||
    p.jobId !== p.preview.invoice.jobId
  )
    throw Error("Saved payment unreadable. Check wallet history; new payments locked.");
  const tx = decodeTransaction(p.signedTransaction);
  validateServicePayment(tx, p.preview.invoice);
  if (!tx.signature || signatureText(tx.signature) !== p.signature || !tx.verifySignatures())
    throw Error("Saved payment signature mismatch. New payments locked.");
  return p;
}
export function persistServicePending(
  store: Pick<Storage, "getItem" | "setItem">,
  p: PendingPayment,
) {
  store.setItem(SERVICE_PENDING_KEY, JSON.stringify(p));
  if (loadServicePending(store)?.signature !== p.signature)
    throw Error("Payment not saved. Nothing submitted.");
}
export async function signServicePayment(
  wallet: TradeWallet,
  p: PaymentPreview,
  guard: () => void,
): Promise<PendingPayment> {
  guard();
  if (
    p.expiresAt > p.invoice.expiresAt ||
    wallet.publicKey?.toBase58() !== p.invoice.payer ||
    Date.now() >= p.expiresAt
  )
    throw Error("Wallet changed or payment preview expired.");
  const tx = decodeTransaction(p.transaction);
  validateServicePayment(tx, p.invoice);
  const message = tx.serializeMessage().toString("base64");
  const signed = await wallet.signTransaction(tx);
  if (
    signed.serializeMessage().toString("base64") !== message ||
    !signed.signature ||
    !signed.verifySignatures()
  )
    throw Error("Wallet changed payment message or did not sign. Nothing submitted.");
  guard();
  if (
    p.expiresAt > p.invoice.expiresAt ||
    wallet.publicKey?.toBase58() !== p.invoice.payer ||
    Date.now() >= p.expiresAt
  )
    throw Error("Payment expired or wallet changed during approval. Nothing submitted.");
  return {
    jobId: p.invoice.jobId,
    customer: p.invoice.customer,
    preview: p,
    signedTransaction: Buffer.from(signed.serialize()).toString("base64"),
    signature: signatureText(signed.signature),
    signedAt: Date.now(),
    state: "pending",
  };
}
export function approvedFor(store: Pick<Storage, "getItem">, customer: string, m: ServiceManifest) {
  const a = JSON.parse(store.getItem(SERVICE_APPROVALS_KEY) || "{}");
  const hash = serviceHash(approvedService(m)),
    all = JSON.parse(store.getItem(SERVICE_REGISTRY_KEY) || "{}");
  const registry = all[customer] as ServiceRegistry | undefined;
  if (
    registry
      ? !registry.entries.some((e) => e.approved && serviceHash(e.manifest) === hash)
      : a[customer] !== hash
  )
    throw Error("Approve this exact provider, payout and fee again.");
}
export function applyServiceReply(j: CustomerJob, raw: unknown): CustomerJob {
  const m = approvedService(j.manifest, Math.min(Date.now(), j.manifest.expiresAt - 1));
  const p = parseServiceText(raw as { kind: string; body?: string });
  if (p.kind === "hax_service_invoice_v1") {
    const i = bindInvoice(p, j.request, m, j.envelope.id, Math.min(Date.now(), p.expiresAt - 1));
    if (j.invoice && serviceHash(j.invoice) !== serviceHash(i))
      throw Error("Conflicting invoice. Payment blocked.");
    return { ...j, invoice: i };
  }
  if (p.kind === "hax_service_notice_v1" && j.invoice) {
    for (const k of [
      "customer",
      "provider",
      "jobId",
      "manifestHash",
      "termsHash",
      "feeAtoms",
    ] as const)
      if (p[k] !== j.request[k]) throw Error("Status binding mismatch.");
    if (p.invoiceHash !== serviceHash(j.invoice)) throw Error("Status invoice mismatch.");
    if (j.notice && p.sequence === j.notice.sequence && serviceHash(p) !== serviceHash(j.notice))
      throw Error("Conflicting status revision.");
    return j.notice && p.sequence <= j.notice.sequence ? j : { ...j, notice: p };
  }
  if (p.kind === "hax_service_result_v1" && j.invoice) {
    const r = bindResult(p, j.request, j.invoice);
    if (j.paymentSignature !== r.paymentSignature)
      throw Error("Result payment signature mismatch.");
    if (j.result && serviceHash(j.result) !== serviceHash(r)) throw Error("Conflicting report.");
    return { ...j, result: r };
  }
  return j;
}

export function clearServicePending(
  store: Pick<Storage, "getItem" | "removeItem">,
  signature: string,
) {
  if (loadServicePending(store)?.signature !== signature) return false;
  store.removeItem(SERVICE_PENDING_KEY);
  return true;
}

/** Every browser private-work mutation (jobs, approvals, pending payment) runs under one cross-tab lock. */
export const SERVICE_WORK_LOCK = "hax-private-work";
export async function withPrivateWorkLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator === "undefined" || !navigator.locks)
    throw Error("Use a browser with Web Locks for private work.");
  let out: T | undefined,
    ran = false;
  await navigator.locks.request(SERVICE_WORK_LOCK, { ifAvailable: true }, async (lock) => {
    if (!lock) throw Error("Private work is busy in another tab. Retry there or wait.");
    out = await fn();
    ran = true;
  });
  if (!ran) throw Error("Private work lock unavailable.");
  return out as T;
}

