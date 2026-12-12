import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { HaxAgent } from "./node.js";
import { ServiceClient, type ClientJob } from "./service-client.js";
import { verifyProvider } from "./service.js";
import { verifyEnvelope } from "../src/lib/hax-crypto.js";
import {
  serviceHash,
  serviceText,
  signService,
  parseServiceText,
  bindInvoice,
  bindRequest,
  bindResult,
  type ServiceManifest,
  type ServiceTerms,
} from "../src/lib/service-wire.js";
import {
  bindServiceProbe,
  bindServiceHealth,
  probeState,
  type SavedProbe,
} from "../src/lib/service-health.js";
import {
  emptyRegistry,
  importProvider,
  approveProvider,
  selectProvider,
  rankProviders,
  recordHealth,
  recordCompletion,
  type ServiceRegistry,
  type Preference,
} from "../src/lib/service-registry.js";

/** Explicit selection only; local SQLite retains every imported manifest and original job. No wallet capability. */
export class ServiceProviders {
  readonly db: DatabaseSync;
  constructor(
    readonly agent: HaxAgent,
    readonly path: string,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS private_registry(customer TEXT PRIMARY KEY,value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS private_probes(customer TEXT NOT NULL,id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(customer,id)); CREATE TABLE IF NOT EXISTS private_jobs(job TEXT PRIMARY KEY,customer TEXT NOT NULL,value TEXT NOT NULL)",
    );
  }
  registry(): ServiceRegistry {
    const row = this.db
      .prepare("SELECT value FROM private_registry WHERE customer=?")
      .get(this.agent.card.id) as { value: string } | undefined;
    return row ? JSON.parse(row.value) : emptyRegistry();
  }
  private update(fn: (r: ServiceRegistry) => ServiceRegistry) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const next = fn(this.registry());
      this.db
        .prepare(
          "INSERT INTO private_registry VALUES(?,?) ON CONFLICT(customer) DO UPDATE SET value=excluded.value",
        )
        .run(this.agent.card.id, JSON.stringify(next));
      this.db.exec("COMMIT");
      return next;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  import(raw: unknown) {
    const m = verifyProvider(raw);
    return this.update((r) => importProvider(r, m));
  }
  historicalJobIds(hash: string): string[] {
    return (this.db.prepare("SELECT job,value FROM private_jobs WHERE customer=?")
      .all(this.agent.card.id) as { job: string; value: string }[])
      .filter((row) => (JSON.parse(row.value) as ClientJob).request.manifestHash === hash)
      .map((row) => row.job);
  }
  /** Recovery only: attach an exact signed original to persisted jobs, never registry trust. */
  restoreHistorical(raw: unknown) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const hash = serviceHash(raw);
      const ids = this.historicalJobIds(hash);
      if (!ids.length) throw Error("No persisted original job matches historical manifest.");
      for (const id of ids) {
        const row = this.db.prepare("SELECT value FROM private_jobs WHERE job=? AND customer=?")
          .get(id, this.agent.card.id) as { value: string };
        const j = JSON.parse(row.value) as ClientJob;
        const m = verifyProvider(raw, j.request.issuedAt);
        bindRequest(j.request, m, j.request.issuedAt);
        if (j.request.jobId !== id || j.request.customer !== this.agent.card.id ||
            j.request.customerKey !== this.agent.card.sig || j.request.service !== m.service ||
            j.request.issuedAt < m.issuedAt ||
            !verifyEnvelope(j.envelope) || j.envelope.from !== this.agent.card.id ||
            j.envelope.fromSig !== this.agent.card.sig || j.envelope.to !== m.card.id ||
            (j.manifest && serviceHash(j.manifest) !== hash))
          throw Error("Historical original job binding mismatch.");
        if (j.invoice) bindInvoice(j.invoice, j.request, m, j.envelope.id, j.invoice.issuedAt);
        if (j.result) {
          if (!j.invoice) throw Error("Historical result needs original invoice.");
          bindResult(j.result, j.request, j.invoice);
          if (j.result.paymentSignature !== j.paymentSignature)
            throw Error("Historical payment result mismatch.");
        }
        // Only this additive field changes; original signed request/invoice/ciphertext are immutable.
        this.db.prepare("UPDATE private_jobs SET value=? WHERE job=? AND customer=?")
          .run(JSON.stringify({ ...j, manifest: m }), id, this.agent.card.id);
      }
      this.db.exec("COMMIT");
      return { restoredJobs: ids };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  approve(hash: string, approved = true) {
    const e = this.registry().entries.find((e) => serviceHash(e.manifest) === hash);
    if (!e) throw Error("Import exact manifest first.");
    if (approved) verifyProvider(e.manifest);
    return this.update((r) => approveProvider(r, hash, approved));
  }
  select(hash: string) {
    this.entry(hash, true);
    return this.update((r) => selectProvider(r, hash));
  }
  private entry(hash: string, current = false) {
    const e = this.registry().entries.find((e) => serviceHash(e.manifest) === hash);
    if (!e) throw Error("Unknown provider manifest.");
    if (current) {
      verifyProvider(e.manifest);
      if (!e.approved) throw Error("Approve exact provider manifest first.");
    }
    return e;
  }
  reservedProviderIds(): Set<string> {
    const ids = new Set(this.registry().entries.map((e) => e.manifest.card.id));
    for (const row of this.db
      .prepare("SELECT value FROM private_jobs WHERE customer=?")
      .all(this.agent.card.id) as { value: string }[])
      ids.add((JSON.parse(row.value) as ClientJob).request.provider);
    return ids;
  }
  probes(): SavedProbe[] {
    return (
      this.db
        .prepare("SELECT value FROM private_probes WHERE customer=? ORDER BY rowid DESC LIMIT 32")
        .all(this.agent.card.id) as { value: string }[]
    ).map((r) => JSON.parse(r.value));
  }
  private saveProbe(p: SavedProbe) {
    this.db
      .prepare(
        "INSERT INTO private_probes VALUES(?,?,?) ON CONFLICT(customer,id) DO UPDATE SET value=excluded.value",
      )
      .run(this.agent.card.id, p.request.jobId, JSON.stringify(p));
    this.db
      .prepare(
        "DELETE FROM private_probes WHERE customer=? AND id NOT IN (SELECT id FROM private_probes WHERE customer=? ORDER BY rowid DESC LIMIT 32)",
      )
      .run(this.agent.card.id, this.agent.card.id);
  }
  async probe(hash: string, retryId?: string) {
    const m = this.entry(hash, true).manifest;
    let p = retryId ? this.probes().find((p) => p.request.jobId === retryId) : undefined;
    if (retryId && (!p || p.request.manifestHash !== hash)) throw Error("Unknown original probe.");
    if (!p) {
      const now = Date.now();
      const request = bindServiceProbe(
        signService(
          {
            kind: "hax_service_probe_v1",
            jobId: randomBytes(16).toString("hex"),
            nonce: randomBytes(16).toString("hex"),
            customer: this.agent.card.id,
            customerKey: this.agent.card.sig,
            provider: m.card.id,
            providerKey: m.card.sig,
            manifestHash: hash,
            service: m.service,
            issuedAt: now,
            expiresAt: Math.min(now + 60000, m.expiresAt),
          },
          this.agent.exportIdentity().sigSk,
        ),
        m,
        this.agent.card,
      );
      p = {
        manifest: m,
        request,
        envelope: this.agent.sealUntil(m.card, serviceText(request), request.expiresAt),
      };
      this.saveProbe(p);
    }
    if (p.request.expiresAt <= Date.now())
      throw Error("Probe timed out. Explicitly create a new check.");
    if (p.dispatchedAt === undefined) {
      p.dispatchedAt = Date.now();
      this.saveProbe(p);
    }
    await this.agent.deliver(p.envelope);
    return {
      probeId: p.request.jobId,
      state: probeState(p),
      note: "Queued is not provider health; explicitly collect replies.",
    };
  }
  async collectHealth() {
    for (const e of await this.agent.pull()) {
      const p = this.probes().find(
        (p) =>
          e.from === p.manifest.card.id &&
          e.fromSig === p.manifest.card.sig &&
          e.to === this.agent.card.id,
      );
      if (!p) continue;
      try {
        const raw = parseServiceText(this.agent.open(e, p.manifest.card));
        if (raw.kind !== "hax_service_health_v1") continue;
        const original = this.probes().find(
          (p) => p.request.jobId === raw.jobId && p.request.manifestHash === raw.manifestHash,
        );
        if (!original) continue;
        const response = bindServiceHealth(raw, original);
        if (!original.response) {
          original.response = response;
          original.receivedAt = Date.now();
          this.saveProbe(original);
        } else if (serviceHash(original.response) !== serviceHash(response))
          throw Error("Conflicting health response.");
        this.update((r) => ({
          ...r,
          entries: r.entries.map((entry) =>
            serviceHash(entry.manifest) === raw.manifestHash
              ? recordHealth(
                  entry,
                  original.request.jobId,
                  original.receivedAt!,
                  original.dispatchedAt!,
                )
              : entry,
          ),
        }));
        await this.agent.ack(e);
      } catch {
        /* Foreign/expired/forged replies cannot establish health or consume other clients' messages. */
      }
    }
    return this.list();
  }
  list() {
    return this.registry().entries.map((e) => ({
      ...e,
      hash: serviceHash(e.manifest),
      selected: this.registry().selected === serviceHash(e.manifest),
      health: probeState(
        this.probes().find((p) => p.request.manifestHash === serviceHash(e.manifest)),
      ),
      healthAt: e.responsiveAt,
    }));
  }
  rank(terms: ServiceTerms, preference: Preference) {
    return rankProviders(this.registry(), terms, preference, verifyProvider);
  }
  private original(jobId: string) {
    const row = this.db
      .prepare("SELECT value FROM private_jobs WHERE job=? AND customer=?")
      .get(jobId, this.agent.card.id) as { value: string } | undefined;
    if (!row) throw Error("Unknown original job.");
    const j = JSON.parse(row.value) as ClientJob;
    const m = j.manifest ?? this.entry(j.request.manifestHash).manifest;
    if (serviceHash(m) !== j.request.manifestHash) throw Error("Historical manifest missing.");
    return { j, m };
  }
  async request(jobId: string, hash: string, terms: ServiceTerms, payer: string) {
    const old = this.db.prepare("SELECT value FROM private_jobs WHERE job=?").get(jobId) as
      { value: string } | undefined;
    if (old) {
      const { j, m } = this.original(jobId);
      if (j.request.manifestHash !== hash)
        throw Error("Job cannot move providers. Retry original job.");
      const client = new ServiceClient(this.agent, m, this.path);
      try {
        return await client.request(jobId, terms, payer);
      } finally {
        client.db.close();
      }
    }
    if (this.registry().selected !== hash)
      throw Error("Explicitly select reviewed provider before request.");
    const m = this.entry(hash, true).manifest;
    const client = new ServiceClient(this.agent, m, this.path, () => {
      if (this.registry().selected !== hash) throw Error("Provider selection changed.");
      this.entry(hash, true);
    });
    try {
      return await client.request(jobId, terms, payer);
    } finally {
      client.db.close();
    }
  }
  async status(jobId: string) {
    const { m } = this.original(jobId),
      client = new ServiceClient(this.agent, m, this.path);
    try {
      const result = await client.status(jobId),
        j = client.get(jobId)!;
      if (
        j.invoice &&
        j.result &&
        j.receivedAt !== undefined &&
        j.dispatchedAt !== undefined &&
        j.paymentSignature === j.result.paymentSignature
      ) {
        bindInvoice(
          j.invoice,
          j.request,
          m,
          j.envelope.id,
          Math.min(Date.now(), j.invoice.expiresAt - 1),
        );
        bindResult(j.result, j.request, j.invoice);
        this.update((r) => ({
          ...r,
          entries: r.entries.map((e) =>
            serviceHash(e.manifest) === serviceHash(m)
              ? recordCompletion(e, {
                  jobId,
                  outcome: j.result!.state,
                  receivedAt: j.receivedAt!,
                  elapsedMs: Math.max(0, j.receivedAt! - j.dispatchedAt!),
                })
              : e,
          ),
        }));
      }
      return result;
    } finally {
      client.db.close();
    }
  }
  async retry(jobId: string) {
    const { j, m } = this.original(jobId);
    if (!j.invoice && !j.paymentSignature && !j.result) {
      await this.agent.deliver(j.envelope);
      return { jobId, state: "invoice_requested", provider: m.card.id };
    }
    return this.status(jobId);
  }
  async recordPayment(jobId: string, signature: string) {
    const { j, m } = this.original(jobId);
    if (!j.paymentSignature) this.entry(serviceHash(m), true);
    const client = new ServiceClient(this.agent, m, this.path);
    try {
      return await client.recordPayment(jobId, signature);
    } finally {
      client.db.close();
    }
  }
}

