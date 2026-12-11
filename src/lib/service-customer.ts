import { Buffer } from "buffer";
import type { Envelope } from "./hax-crypto";
import type { TradeWallet } from "./trade-wallet";
import { signatureText } from "./mainnet-trade";
import { approvedService } from "./service-manifest";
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
import {
  decodeTransaction,
  validateServicePayment,
  type PaymentPreview,
} from "./service-payment";
export const SERVICE_JOBS_KEY = "hax.private-work.jobs.v1",
  SERVICE_APPROVALS_KEY = "hax.private-work.approvals.v1",
  SERVICE_PENDING_KEY = "hax.private-work.pending.v1";
export type CustomerJob = {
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
export function loadServiceJobs(
  store: Pick<Storage, "getItem">,
): CustomerJob[] {
  const raw = JSON.parse(store.getItem(SERVICE_JOBS_KEY) || "[]");
  if (!Array.isArray(raw) || raw.length > 20)
    throw Error(
      "Saved private jobs unreadable. Resolve payments before new work.",
    );
  for (const j of raw) {
    const m = approvedService(
      j.manifest,
      Math.min(Date.now(), j.manifest.expiresAt - 1),
    );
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
export function saveServiceJob(
  store: Pick<Storage, "getItem" | "setItem">,
  j: CustomerJob,
) {
  const jobs = loadServiceJobs(store);
  if (
    !jobs.some((x) => x.request.jobId === j.request.jobId) &&
    jobs.length >= 20
  )
    throw Error(
      "Private work storage full. Export completed records before new work.",
    );
  store.setItem(
    SERVICE_JOBS_KEY,
    JSON.stringify([
      j,
      ...jobs.filter((x) => x.request.jobId !== j.request.jobId),
    ]),
  );
  if (loadServiceJobs(store)[0]?.envelope.sig !== j.envelope.sig)
    throw Error("Could not durably save private request.");
}
export function loadServicePending(
  store: Pick<Storage, "getItem">,
): PendingPayment | null {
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
    throw Error(
      "Saved payment unreadable. Check wallet history; new payments locked.",
    );
  const tx = decodeTransaction(p.signedTransaction);
  validateServicePayment(tx, p.preview.invoice);
  if (
    !tx.signature ||
    signatureText(tx.signature) !== p.signature ||
    !tx.verifySignatures()
  )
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
    throw Error(
      "Wallet changed payment message or did not sign. Nothing submitted.",
    );
  guard();
  if (
    p.expiresAt > p.invoice.expiresAt ||
    wallet.publicKey?.toBase58() !== p.invoice.payer ||
    Date.now() >= p.expiresAt
  )
    throw Error(
      "Payment expired or wallet changed during approval. Nothing submitted.",
    );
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
export function approvedFor(
  store: Pick<Storage, "getItem">,
  customer: string,
  m: ServiceManifest,
) {
  const a = JSON.parse(store.getItem(SERVICE_APPROVALS_KEY) || "{}");
  if (a[customer] !== serviceHash(approvedService(m)))
    throw Error("Approve this exact provider, payout and fee again.");
}
export function applyServiceReply(j: CustomerJob, raw: unknown): CustomerJob {
  const m = approvedService(
    j.manifest,
    Math.min(Date.now(), j.manifest.expiresAt - 1),
  );
  const p = parseServiceText(raw as { kind: string; body?: string });
  if (p.kind === "hax_service_invoice_v1") {
    const i = bindInvoice(p, j.request, m, j.envelope.id);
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
    if (p.invoiceHash !== serviceHash(j.invoice))
      throw Error("Status invoice mismatch.");
    if (
      j.notice &&
      p.sequence === j.notice.sequence &&
      serviceHash(p) !== serviceHash(j.notice)
    )
      throw Error("Conflicting status revision.");
    return j.notice && p.sequence <= j.notice.sequence
      ? j
      : { ...j, notice: p };
  }
  if (p.kind === "hax_service_result_v1" && j.invoice) {
    const r = bindResult(p, j.request, j.invoice);
    if (j.paymentSignature !== r.paymentSignature)
      throw Error("Result payment signature mismatch.");
    if (j.result && serviceHash(j.result) !== serviceHash(r))
      throw Error("Conflicting report.");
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
