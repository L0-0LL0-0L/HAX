import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { HaxAgent, type Envelope } from "./node.js";
import {
  verifyEnvelope,
  open as openHistorical,
} from "../src/lib/hax-crypto.js";
import { verifyProvider } from "./service.js";
import {
  serviceHash,
  serviceText,
  signService,
  bindRequest,
  bindInvoice,
  bindResult,
  bindProof,
  parseServiceText,
  type ServiceManifest,
  type ServiceTerms,
  type ServiceRequest,
  type ServiceInvoice,
  type ServiceResult,
  type ServiceNotice,
} from "../src/lib/service-wire.js";
type ClientJob = {
  request: ServiceRequest;
  envelope: Envelope;
  invoice?: ServiceInvoice;
  result?: ServiceResult;
  notice?: ServiceNotice;
  proof?: Envelope;
  proofBody?: import("../src/lib/service-wire.js").ServiceProof;
  status?: Envelope;
  paymentSignature?: string;
};
export class ServiceClient {
  readonly db: DatabaseSync;
  constructor(
    readonly agent: HaxAgent,
    readonly approved: ServiceManifest,
    dbPath: string,
  ) {
    verifyProvider(approved, Math.min(Date.now(), approved.expiresAt - 1));
    this.db = new DatabaseSync(dbPath);
    this.db.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS private_jobs(job TEXT PRIMARY KEY,customer TEXT NOT NULL,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS private_inbox(id TEXT PRIMARY KEY,envelope TEXT NOT NULL,payload TEXT);",
    );
    if (
      !(
        this.db.prepare("PRAGMA table_info(private_inbox)").all() as {
          name: string;
        }[]
      ).some((c) => c.name === "payload")
    )
      this.db.exec("ALTER TABLE private_inbox ADD COLUMN payload TEXT");
  }
  get(jobId: string): ClientJob | undefined {
    const row = this.db
      .prepare("SELECT customer,value FROM private_jobs WHERE job=?")
      .get(jobId) as { customer: string; value: string } | undefined;
    if (!row) return;
    if (row.customer !== this.agent.card.id)
      throw Error("Private job belongs to another customer.");
    const j = JSON.parse(row.value) as ClientJob;
    bindRequest(
      j.request,
      this.approved,
      Math.min(Date.now(), j.request.expiresAt - 1),
    );
    if (
      !verifyEnvelope(j.envelope) ||
      j.envelope.from !== this.agent.card.id ||
      j.envelope.fromSig !== this.agent.card.sig ||
      j.envelope.to !== this.approved.card.id
    )
      throw Error("Original service request binding invalid.");
    return j;
  }
  save(j: ClientJob) {
    this.db
      .prepare(
        "INSERT INTO private_jobs VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET value=excluded.value",
      )
      .run(j.request.jobId, this.agent.card.id, JSON.stringify(j));
  }
  async request(jobId: string, terms: ServiceTerms, payer: string) {
    const m = verifyProvider(this.approved);
    let j = this.get(jobId);
    if (j) {
      if (
        serviceHash(j.request.terms) !== serviceHash(terms) ||
        j.request.payer !== payer ||
        j.request.manifestHash !== serviceHash(m)
      )
        throw Error("Private job immutable terms changed.");
    } else {
      const now = Date.now();
      const r = bindRequest(
        signService(
          {
            kind: "hax_service_request_v1",
            customer: this.agent.card.id,
            customerKey: this.agent.card.sig,
            provider: m.card.id,
            jobId,
            service: m.service,
            manifestHash: serviceHash(m),
            termsHash: serviceHash(terms),
            feeAtoms: m.feeAtoms,
            terms,
            payer,
            issuedAt: now,
            expiresAt: Math.min(m.expiresAt, now + 86400000),
          },
          this.agent.exportIdentity().sigSk,
        ),
        m,
      );
      j = {
        request: r,
        envelope: this.agent.seal(m.card, serviceText(r), 86400),
      };
      this.save(j);
    }
    await this.agent.deliver(j.envelope);
    return { jobId, state: "invoice_requested" };
  }
  async recordPayment(jobId: string, signature: string) {
    const j = this.get(jobId);
    if (!j?.invoice) throw Error("Collect bound invoice first.");
    if (j.paymentSignature && j.paymentSignature !== signature)
      throw Error("Payment proof cannot change; reconcile original payment.");
    if (!j.proof) {
      const p = bindProof(
        {
          kind: "hax_service_payment_v1",
          customer: j.request.customer,
          provider: j.request.provider,
          jobId,
          service: j.request.service,
          manifestHash: j.request.manifestHash,
          termsHash: j.request.termsHash,
          feeAtoms: j.request.feeAtoms,
          invoiceHash: serviceHash(j.invoice),
          signature,
          submittedAt: Date.now(),
        },
        j.invoice,
      );
      j.proofBody = p;
      j.proof = this.agent.seal(this.approved.card, serviceText(p), 86400);
      j.paymentSignature = signature;
      this.save(j);
    }
    await this.retryProof(j);
    return this.status(jobId);
  }
  private async retryProof(j: ClientJob) {
    if (!j.proof) return;
    if (j.proof.exp <= Date.now()) {
      if (!j.proofBody)
        throw Error(
          "Expired proof needs original signed payment evidence recovery.",
        );
      bindProof(j.proofBody, j.invoice!);
      j.proof = this.agent.seal(
        this.approved.card,
        serviceText(j.proofBody),
        86400,
      );
      this.save(j);
    }
    await this.agent.deliver(j.proof);
  }
  async status(jobId: string) {
    let j = this.get(jobId);
    if (!j) throw Error("Unknown private job.");
    for (const e of await this.agent.pull()) {
      if (
        e.from !== this.approved.card.id ||
        e.to !== this.agent.card.id ||
        e.fromSig !== this.approved.card.sig
      )
        continue;
      let p;
      try {
        p = parseServiceText(this.agent.open(e, this.approved.card));
      } catch {
        continue;
      }
      // Save authenticated parsed payload AND ciphertext before ACK; transport expiry cannot erase a receipt.
      this.db
        .prepare(
          "INSERT OR IGNORE INTO private_inbox(id,envelope,payload) VALUES(?,?,?)",
        )
        .run(e.id, JSON.stringify(e), JSON.stringify(p));
      await this.agent.ack(e);
    }
    const messages = [];
    for (const row of this.db
      .prepare("SELECT id,envelope,payload FROM private_inbox")
      .all() as { id: string; envelope: string; payload: string | null }[]) {
      try {
        let p;
        if (row.payload)
          p = parseServiceText({ kind: "text", body: row.payload });
        else {
          const e = JSON.parse(row.envelope) as Envelope;
          p = parseServiceText(
            openHistorical(
              this.agent.exportIdentity(),
              e,
              this.approved.card,
              Math.min(Date.now(), e.exp - 1),
            ),
          );
          this.db
            .prepare("UPDATE private_inbox SET payload=? WHERE id=?")
            .run(JSON.stringify(p), row.id);
        }
        if (p.jobId === jobId) messages.push(p);
      } catch {
        /* malformed/expired old transport cannot block newer authenticated data */
      }
    }
    for (const p of messages.filter(
      (p) => p.kind === "hax_service_invoice_v1",
    )) {
      if (p.kind !== "hax_service_invoice_v1") continue;
      const i = bindInvoice(
        p,
        j.request,
        this.approved,
        j.envelope.id,
        Math.min(Date.now(), p.expiresAt - 1),
      );
      if (j.invoice && serviceHash(i) !== serviceHash(j.invoice))
        throw Error("Conflicting invoice.");
      j.invoice = i;
      this.save(j);
    }
    for (const p of messages.filter(
      (p) => p.kind !== "hax_service_invoice_v1",
    )) {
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
        if (!j.notice || p.sequence > j.notice.sequence) j.notice = p;
      }
      if (p.kind === "hax_service_result_v1" && j.invoice) {
        const r = bindResult(p, j.request, j.invoice);
        if (r.paymentSignature !== j.paymentSignature)
          throw Error("Report payment mismatch.");
        if (j.result && serviceHash(r) !== serviceHash(j.result))
          throw Error("Conflicting report.");
        j.result = r;
      }
    }
    this.save(j);
    if (j.invoice && !j.result) {
      await this.retryProof(j);
      if (!j.status || j.status.exp <= Date.now()) {
        j.status = this.agent.seal(
          this.approved.card,
          serviceText({
            kind: "hax_service_status_v1",
            customer: j.request.customer,
            provider: j.request.provider,
            jobId,
            service: j.request.service,
            manifestHash: j.request.manifestHash,
            termsHash: j.request.termsHash,
            feeAtoms: j.request.feeAtoms,
            invoiceHash: serviceHash(j.invoice),
          }),
          86400,
        );
        this.save(j);
      }
      await this.agent.deliver(j.status);
    }
    return {
      jobId,
      state:
        j.result?.state ??
        j.notice?.state ??
        (j.paymentSignature
          ? "payment_verification_pending"
          : j.invoice
            ? "awaiting_payment"
            : "invoice_requested"),
      invoice: j.invoice,
      result: j.result,
      notice: j.notice,
    };
  }
  static jobId() {
    return randomBytes(16).toString("hex");
  }
}
