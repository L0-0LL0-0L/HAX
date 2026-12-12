import { DatabaseSync } from "node:sqlite";
import { Connection, Transaction, type Message } from "@solana/web3.js";
import { HaxAgent, type SignedCard, type Envelope } from "./node.js";
import { verifyCard, verifyEnvelope } from "../src/lib/hax-crypto.js";
import {
  bindRequest,
  bindProof,
  bindInvoice,
  bindResult,
  serviceHash,
  signService,
  serviceText,
  parseServiceText,
  limitsPass,
  type ServiceManifest,
  type ServiceRequest,
  type ServiceInvoice,
  type ServiceResult,
  serviceResultSchema,
} from "../src/lib/service-wire.js";
import { classifyPaymentEvidence, type PaymentEvidence } from "../src/lib/service-payment.js";
import { MAINNET_GENESIS } from "../src/lib/mainnet-trade.js";
import { verifyProvider } from "./service.js";
import type { Pricer } from "./worker.js";
import { bindServiceProbe } from "../src/lib/service-health.js";
export async function finalizedPayment(rpc: string, signature: string): Promise<PaymentEvidence> {
  const url = new URL(rpc);
  if (url.protocol !== "https:") throw Error("Use HTTPS mainnet RPC.");
  const c = new Connection(url.href, {
    commitment: "finalized",
    disableRetryOnRateLimit: true,
    fetch: async (u, i) => {
      const r = await fetch(u, { ...i, redirect: "manual", signal: AbortSignal.timeout(15000) });
      if (r.status >= 300 && r.status < 400) throw Error("RPC unavailable.");
      return r;
    },
  });
  if ((await c.getGenesisHash()) !== MAINNET_GENESIS) throw Error("RPC is not Solana mainnet.");
  const [status, value] = await Promise.all([
    c.getSignatureStatuses([signature], { searchTransactionHistory: true }),
    c.getTransaction(signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 }),
  ]);
  if (
    !value ||
    value.version === 0 ||
    status.value[0]?.confirmationStatus !== "finalized" ||
    !value.meta
  )
    throw Error("Payment not finalized.");
  return {
    signature: value.transaction.signatures[0]!,
    finalized: true,
    err: value.meta.err,
    blockTime: value.blockTime ?? null,
    transaction: Transaction.populate(
      value.transaction.message as Message,
      value.transaction.signatures,
    ),
    keys: (value.transaction.message as Message).accountKeys.map((k) => k.toBase58()),
    pre: value.meta.preTokenBalances ?? [],
    post: value.meta.postTokenBalances ?? [],
  };
}
export type ServiceJob = {
  manifest: ServiceManifest;
  request: ServiceRequest;
  requestEnvelope: Envelope;
  invoice: ServiceInvoice;
  invoiceEnvelope: Envelope;
  state: "awaiting_payment" | "paid" | "running" | "delivered" | "refund_due";
  paymentSignature?: string;
  proof?: import("../src/lib/service-wire.js").ServiceProof;
  result?: ServiceResult;
  resultEnvelope?: Envelope;
  leaseUntil?: number;
  leaseToken?: string;
  noticeEnvelope?: Envelope;
  noticeState?: string;
  noticeSequence?: number;
  lastDeliveredAt?: number;
};
export class ServiceWorker {
  readonly db: DatabaseSync;
  private busy = false;
  constructor(
    readonly agent: HaxAgent,
    readonly manifest: ServiceManifest,
    readonly customer: SignedCard,
    readonly price: Pricer,
    readonly evidence: (s: string) => Promise<PaymentEvidence>,
    path: string,
    readonly afterPaid: () => void = () => {},
  ) {
    verifyProvider(manifest, Math.min(Date.now(), manifest.expiresAt - 1));
    verifyCard(customer);
    if (agent.card.id !== manifest.card.id || agent.card.sig !== manifest.card.sig)
      throw Error("Service provider identity mismatch.");
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS service_jobs(job TEXT PRIMARY KEY,customer TEXT NOT NULL,state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS service_payments(signature TEXT PRIMARY KEY,job TEXT UNIQUE NOT NULL); CREATE TABLE IF NOT EXISTS service_inbox(id TEXT PRIMARY KEY,envelope TEXT NOT NULL);",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS service_probes(id TEXT PRIMARY KEY,request TEXT NOT NULL,envelope TEXT NOT NULL,expires INTEGER NOT NULL,nonce TEXT UNIQUE NOT NULL)",
    );
  }
  get(jobId: string): ServiceJob | undefined {
    const row = this.db
      .prepare("SELECT customer,state FROM service_jobs WHERE job=?")
      .get(jobId) as { customer: string; state: string } | undefined;
    if (!row) return;
    if (row.customer !== this.customer.id) throw Error("Job belongs to another customer.");
    const j = JSON.parse(row.state) as ServiceJob,
      m = verifyProvider(j.manifest, Math.min(Date.now(), j.manifest.expiresAt - 1));
    bindRequest(j.request, m, Math.min(Date.now(), j.request.expiresAt - 1));
    bindInvoice(
      j.invoice,
      j.request,
      m,
      j.requestEnvelope.id,
      Math.min(Date.now(), j.invoice.expiresAt - 1),
    );
    if (
      !verifyEnvelope(j.requestEnvelope) ||
      j.request.customer !== this.customer.id ||
      j.request.customerKey !== this.customer.sig ||
      j.request.provider !== this.agent.card.id ||
      j.requestEnvelope.fromSig !== this.customer.sig ||
      j.requestEnvelope.to !== this.agent.card.id ||
      !["awaiting_payment", "paid", "running", "delivered", "refund_due"].includes(j.state)
    )
      throw Error("Malformed provider job.");
    if (j.result) bindResult(j.result, j.request, j.invoice);
    if (j.proof) bindProof(j.proof, j.invoice);
    return j;
  }
  save(j: ServiceJob) {
    this.db
      .prepare(
        "INSERT INTO service_jobs VALUES(?,?,?) ON CONFLICT(job) DO UPDATE SET state=excluded.state WHERE customer=excluded.customer",
      )
      .run(j.request.jobId, this.customer.id, JSON.stringify(j));
  }
  private mutate(id: string, fn: (j: ServiceJob) => void): ServiceJob {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const j = this.get(id);
      if (!j) throw Error("Unknown private job.");
      fn(j);
      this.save(j);
      this.db.exec("COMMIT");
      return j;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  async accept(e: Envelope) {
    if (
      e.from !== this.customer.id ||
      e.fromSig !== this.customer.sig ||
      e.to !== this.agent.card.id
    )
      throw Error("Untrusted service customer.");
    const p = parseServiceText(this.agent.open(e, this.customer));
    if (p.kind === "hax_service_probe_v1") {
      const now = Date.now();
      const m = verifyProvider(this.manifest),
        probe = bindServiceProbe(p, m, this.customer, now);
      if (probe.issuedAt < e.ts - 2000 || probe.expiresAt > e.exp)
        throw Error("Probe envelope deadline mismatch.");
      let responseEnvelope: Envelope;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const old = this.db
          .prepare("SELECT request,envelope FROM service_probes WHERE id=?")
          .get(probe.jobId) as { request: string; envelope: string } | undefined;
        if (old) {
          if (old.request !== serviceHash([probe, e.id])) throw Error("Probe replay conflict.");
          responseEnvelope = JSON.parse(old.envelope);
        } else {
          this.db.prepare("DELETE FROM service_probes WHERE expires < ?").run(now - 120000);
          if (
            (this.db.prepare("SELECT count(*) n FROM service_probes").get() as { n: number }).n >=
            64
          )
            throw Error("Probe capacity reached.");
          if (this.db.prepare("SELECT id FROM service_probes WHERE nonce=?").get(probe.nonce))
            throw Error("Probe nonce replay conflict.");
          const { signature, ...fields } = probe;
          const response = signService(
            {
              ...fields,
              kind: "hax_service_health_v1" as const,
              requestId: e.id,
              respondedAt: now,
            },
            this.agent.exportIdentity().sigSk,
          );
          responseEnvelope = this.agent.sealUntil(
            this.customer,
            serviceText(response),
            probe.expiresAt,
          );
          this.db
            .prepare("INSERT INTO service_probes VALUES(?,?,?,?,?)")
            .run(
              probe.jobId,
              serviceHash([probe, e.id]),
              JSON.stringify(responseEnvelope),
              probe.expiresAt,
              probe.nonce,
            );
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
      await this.agent.deliver(responseEnvelope);
      return;
    }
    if (p.kind === "hax_service_request_v1") {
      const old = this.get(p.jobId);
      if (old) {
        if (serviceHash(p) !== serviceHash(old.request) || e.id !== old.requestEnvelope.id)
          throw Error("Immutable service request conflict.");
        await this.deliver(old);
        return;
      }
      if ((this.db.prepare("SELECT count(*) n FROM service_jobs").get() as { n: number }).n >= 1000)
        throw Error("Provider job capacity reached.");
      const m = verifyProvider(this.manifest),
        r = bindRequest(p, m);
      if (
        r.customer !== this.customer.id ||
        r.customerKey !== this.customer.sig ||
        r.issuedAt < e.ts - 2000 ||
        r.expiresAt > e.exp
      )
        throw Error("Service request sender or deadline mismatch.");
      const { terms, customerKey, signature, ...binding } = r,
        now = Date.now();
      const i = signService(
        {
          ...binding,
          kind: "hax_service_invoice_v1" as const,
          requestId: e.id,
          payout: m.payout,
          mint: m.mint,
          network: m.network,
          decimals: m.decimals,
          reference: serviceHash([
            "HAX-SERVICE-PAYMENT/1",
            r.customer,
            r.provider,
            r.jobId,
            r.manifestHash,
            r.termsHash,
            e.id,
          ]),
          issuedAt: now,
          expiresAt: Math.min(r.expiresAt, m.expiresAt, now + 600000),
        },
        this.agent.exportIdentity().sigSk,
      );
      bindInvoice(i, r, m, e.id);
      const j: ServiceJob = {
        manifest: m,
        request: r,
        requestEnvelope: e,
        invoice: i,
        invoiceEnvelope: this.agent.seal(this.customer, serviceText(i), 86400),
        state: "awaiting_payment",
      };
      // Competing processes may create an invoice, but only the first immutable record wins.
      this.db
        .prepare("INSERT OR IGNORE INTO service_jobs VALUES(?,?,?)")
        .run(r.jobId, this.customer.id, JSON.stringify(j));
      const saved = this.get(r.jobId)!;
      if (serviceHash(saved.request) !== serviceHash(r) || saved.requestEnvelope.id !== e.id)
        throw Error("Immutable service request conflict.");
      await this.deliver(saved);
      return;
    }
    if (p.kind === "hax_service_health_v1") throw Error("Unexpected provider health reply.");
    const j = this.get(p.jobId);
    if (
      !j ||
      p.customer !== this.customer.id ||
      p.provider !== this.agent.card.id ||
      p.manifestHash !== j.request.manifestHash ||
      p.termsHash !== j.request.termsHash ||
      p.feeAtoms !== j.request.feeAtoms
    )
      throw Error("Unknown or unbound service job.");
    if (p.kind === "hax_service_payment_v1") {
      const proof = bindProof(p, j.invoice);
      this.mutate(p.jobId, (latest) => {
        if (latest.paymentSignature && latest.paymentSignature !== proof.signature)
          throw Error("Job already paid.");
        if (latest.proof && serviceHash(latest.proof) !== serviceHash(proof))
          throw Error("Immutable payment proof conflict.");
        latest.proof = proof;
      });
      // Persisted before RPC and before ACK. Transient verification failure can recover without a new payment.
      await this.verifyPending(p.jobId);
      await this.execute(p.jobId);
      await this.deliver(this.get(p.jobId)!);
      return;
    }
    if (p.kind === "hax_service_status_v1" && p.invoiceHash === serviceHash(j.invoice)) {
      await this.verifyPending(p.jobId);
      await this.execute(p.jobId);
      await this.deliver(this.get(p.jobId)!);
      return;
    }
    throw Error("Unsupported service message.");
  }
  async verifyPending(id: string) {
    const j = this.get(id);
    if (!j?.proof || j.paymentSignature || j.result) return;
    // Timing comes from finalized chain blockTime, never the customer's proof submittedAt.
    let timing: "timely" | "late";
    try {
      const ev = await this.evidence(j.proof.signature);
      timing = classifyPaymentEvidence(ev, j.invoice, j.proof.signature);
    } catch {
      await this.notice(id, "payment_rejected", "payment_unverified");
      return;
    }
    let accepted = false;
    this.mutate(id, (latest) => {
      if (latest.paymentSignature) {
        if (latest.paymentSignature !== j.proof!.signature) throw Error("Job already paid.");
        return;
      }
      const old = this.db
        .prepare("SELECT job FROM service_payments WHERE signature=?")
        .get(j.proof!.signature) as { job: string } | undefined;
      if (old && old.job !== id) throw Error("Payment signature already used for another job.");
      this.db
        .prepare("INSERT OR IGNORE INTO service_payments VALUES(?,?)")
        .run(j.proof!.signature, id);
      latest.paymentSignature = j.proof!.signature;
      latest.state = "paid";
      delete latest.noticeState;
      delete latest.noticeEnvelope;
      accepted = true;
      // An exact finalized payment after invoice expiry never runs analysis: atomically recorded as refund_due/payment_expired.
      if (timing === "late") {
        const r = latest.request;
        latest.result = {
          kind: "hax_service_result_v1",
          customer: r.customer,
          provider: r.provider,
          jobId: id,
          service: r.service,
          manifestHash: r.manifestHash,
          termsHash: r.termsHash,
          feeAtoms: r.feeAtoms,
          invoiceHash: serviceHash(latest.invoice),
          paymentSignature: latest.paymentSignature,
          state: "refund_due",
          observedAt: Date.now(),
          slot: 0,
          estimateInAtoms: "0",
          estimateOutAtoms: "0",
          minOutAtoms: "0",
          feeEstimateAtoms: "0",
          feeMint: latest.invoice.mint,
          priceImpactPct: "0",
          limitsPassed: false,
          error: "payment_expired",
          assumptions: "confirmed-bank indicative exact-in; no execution authorization",
        };
        latest.resultEnvelope = this.agent.seal(this.customer, serviceText(latest.result), 86400);
        latest.state = "refund_due";
      }
    });
    if (accepted) this.afterPaid();
  }
  async execute(id: string) {
    const token = crypto.randomUUID();
    let claimed = false;
    let j = this.mutate(id, (j) => {
      if (
        !j.paymentSignature ||
        j.result ||
        (j.state === "running" && (j.leaseUntil ?? 0) > Date.now())
      )
        return;
      j.state = "running";
      j.leaseUntil = Date.now() + 60000;
      j.leaseToken = token;
      claimed = true;
    });
    if (!claimed) return;
    const binding = {
      customer: j.request.customer,
      provider: j.request.provider,
      jobId: id,
      service: j.request.service,
      manifestHash: j.request.manifestHash,
      termsHash: j.request.termsHash,
      feeAtoms: j.request.feeAtoms,
    };
    let result: ServiceResult;
    try {
      const q = await Promise.race([
        this.price({
          pool: j.request.terms.pool,
          inputMint: "So11111111111111111111111111111111111111112",
          outputMint: j.invoice.mint,
          mode: "exact_in",
          amountAtoms: j.request.terms.amountAtoms,
          slippageBps: j.request.terms.slippageBps,
        }),
        new Promise<never>((_, reject) => {
          const t = setTimeout(() => reject(Error("unavailable")), 30000);
          t.unref();
        }),
      ]);
      // Slot must come from the same bank snapshot as the quote, never a separate RPC read.
      if (
        !q.minOutAtoms ||
        !Number.isSafeInteger(q.snapshotSlot) ||
        (q.snapshotSlot ?? 0) <= 0 ||
        Date.now() - q.observedAt > 30000 ||
        q.observedAt > Date.now() + 2000 ||
        q.estimateInAtoms !== j.request.terms.amountAtoms
      )
        throw Error("stale");
      result = serviceResultSchema.parse({
        kind: "hax_service_result_v1",
        ...binding,
        invoiceHash: serviceHash(j.invoice),
        paymentSignature: j.paymentSignature!,
        state: "delivered",
        observedAt: q.observedAt,
        slot: q.snapshotSlot!,
        estimateInAtoms: q.estimateInAtoms,
        estimateOutAtoms: q.estimateOutAtoms,
        minOutAtoms: q.minOutAtoms,
        feeEstimateAtoms: q.feeAtoms,
        feeMint: q.feeMint,
        priceImpactPct: q.priceImpactPct,
        limitsPassed: limitsPass(j.request.terms, {
          minOutAtoms: q.minOutAtoms,
          feeEstimateAtoms: q.feeAtoms,
          priceImpactPct: q.priceImpactPct,
        }),
        error: "none",
        assumptions: "confirmed-bank indicative exact-in; no execution authorization",
      });
    } catch {
      result = {
        kind: "hax_service_result_v1",
        ...binding,
        invoiceHash: serviceHash(j.invoice),
        paymentSignature: j.paymentSignature!,
        state: "refund_due",
        observedAt: Date.now(),
        slot: 0,
        estimateInAtoms: "0",
        estimateOutAtoms: "0",
        minOutAtoms: "0",
        feeEstimateAtoms: "0",
        feeMint: j.invoice.mint,
        priceImpactPct: "0",
        limitsPassed: false,
        error: "analysis_failed",
        assumptions: "confirmed-bank indicative exact-in; no execution authorization",
      };
    }
    this.mutate(id, (latest) => {
      if (latest.result || latest.leaseToken !== token) return;
      latest.result = result;
      latest.resultEnvelope = this.agent.seal(this.customer, serviceText(result), 86400);
      latest.state = result.state === "delivered" ? "delivered" : "refund_due";
      latest.leaseUntil = 0;
    });
  }
  async notice(
    id: string,
    state: "awaiting_payment" | "payment_rejected" | "paid" | "running" | "refund_due",
    error: "none" | "payment_unverified" | "analysis_failed" = "none",
  ) {
    const j = this.mutate(id, (latest) => {
      if (latest.result || (state === "payment_rejected" && latest.paymentSignature)) return;
      if (
        latest.noticeState !== state ||
        !latest.noticeEnvelope ||
        latest.noticeEnvelope.exp <= Date.now()
      ) {
        latest.noticeSequence = (latest.noticeSequence ?? 0) + 1;
        latest.noticeEnvelope = this.agent.seal(
          this.customer,
          serviceText({
            kind: "hax_service_notice_v1",
            customer: latest.request.customer,
            provider: latest.request.provider,
            jobId: id,
            service: latest.request.service,
            manifestHash: latest.request.manifestHash,
            termsHash: latest.request.termsHash,
            feeAtoms: latest.request.feeAtoms,
            invoiceHash: serviceHash(latest.invoice),
            sequence: latest.noticeSequence,
            state,
            error,
          }),
          86400,
        );
        latest.noticeState = state;
      }
    });
    if (j.noticeEnvelope && !j.result) await this.agent.deliver(j.noticeEnvelope);
  }
  async deliver(j: ServiceJob) {
    j = this.mutate(j.request.jobId, (latest) => {
      // Renew expired transport only. Immutable invoice/result/body, job and payment do not change.
      if (latest.result && (!latest.resultEnvelope || latest.resultEnvelope.exp <= Date.now()))
        latest.resultEnvelope = this.agent.seal(this.customer, serviceText(latest.result), 86400);
      if (!latest.result && latest.invoiceEnvelope.exp <= Date.now())
        latest.invoiceEnvelope = this.agent.seal(this.customer, serviceText(latest.invoice), 86400);
    });
    await this.agent.deliver(j.resultEnvelope ?? j.invoiceEnvelope);
    this.mutate(j.request.jobId, (latest) => {
      latest.lastDeliveredAt = Date.now();
    });
    if (!j.result)
      await this.notice(
        j.request.jobId,
        j.noticeState === "payment_rejected"
          ? "payment_rejected"
          : (j.state as "awaiting_payment" | "paid" | "running" | "refund_due"),
        j.noticeState === "payment_rejected" ? "payment_unverified" : "none",
      );
  }
  async runOnce() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const e of (await this.agent.pull()).slice(0, 20)) {
        try {
          await this.accept(e);
          await this.agent.ack(e);
        } catch {
          /* No private terms/provider bodies in logs; durable jobs/proofs recover on later cycles. */
        }
      }
      const rows = this.db
        .prepare(
          "SELECT job FROM service_jobs WHERE customer=? ORDER BY coalesce(json_extract(state,'$.lastDeliveredAt'),0) LIMIT 20",
        )
        .all(this.customer.id) as { job: string }[];
      for (const { job } of rows) {
        try {
          await this.verifyPending(job);
          await this.execute(job);
          await this.deliver(this.get(job)!);
        } catch {
          /* bounded retry; never request another charge */
        }
      }
    } finally {
      this.busy = false;
    }
  }
}

