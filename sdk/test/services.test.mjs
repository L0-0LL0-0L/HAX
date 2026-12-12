// Two disposable unfunded providers. In-memory transport here; live mailbox smoke is separate.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { Worker } from "node:worker_threads";
import { HaxAgent } from "../dist/sdk/node.js";
import { ServiceProviders } from "../dist/sdk/services.js";
import { ServiceClient } from "../dist/sdk/service-client.js";
import { ServiceWorker } from "../dist/sdk/service-worker.js";
import { AgentClient } from "../dist/sdk/agent-client.js";
import {
  publishService,
  serviceHash,
  serviceText,
  signService,
  parseServiceText,
  SERVICE_POOL,
} from "../dist/sdk/service.js";
const terms = {
  pool: SERVICE_POOL,
  direction: "SOL_TO_USDC",
  amountAtoms: "10000000",
  slippageBps: 50,
  minOutAtoms: "0",
  maxImpactBps: 200,
  maxFeeAtoms: "10000",
};
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "hax-providers-")),
    agents = await Promise.all(["C", "P1", "P2", "Foreign"].map((n) => HaxAgent.create(n))),
    [customer, p1, p2, foreign] = agents;
  const queue = new Map(),
    sent = [];
  for (const a of agents) {
    a.deliver = async (e) => {
      queue.set(e.from + e.id, e);
      sent.push(e);
      return { result: "accepted", id: e.id };
    };
    a.pull = async () => [...queue.values()].filter((e) => e.to === a.card.id);
    a.ack = async (e) => queue.delete(e.from + e.id);
  }
  const manifests = [
    publishService(p1, Keypair.generate().publicKey.toBase58(), "100000"),
    publishService(p2, Keypair.generate().publicKey.toBase58(), "200000"),
  ];
  let executed = 0;
  const worker = (index) =>
    new ServiceWorker(
      agents[index + 1],
      manifests[index],
      customer.card,
      async () => {
        executed++;
        throw Error("No unpaid analysis");
      },
      async () => {
        throw Error("No payment");
      },
      join(dir, `provider${index}.sqlite`),
    );
  const client = () => new ServiceProviders(customer, join(dir, "client.sqlite"));
  const c = client();
  for (const m of manifests) {
    c.import(m);
    c.approve(serviceHash(m));
  }
  c.db.close();
  return {
    dir,
    customer,
    p1,
    p2,
    foreign,
    manifests,
    worker,
    client,
    queue,
    sent,
    executed: () => executed,
  };
}
test("explicit correlated health, restart/retry same ciphertext, no jobs/billing/analysis; ranked selection sends no terms", async () => {
  const f = await fixture(),
    h = serviceHash(f.manifests[0]);
  let c = f.client();
  const q = await c.probe(h),
    original = c.probes()[0].envelope;
  c.db.close();
  c = f.client();
  await c.probe(h, q.probeId);
  assert.deepEqual(c.probes()[0].envelope, original);
  const w = f.worker(0);
  await w.runOnce();
  const reply = f.sent.find((e) => e.from === f.p1.card.id);
  w.db.close();
  const restarted = f.worker(0);
  await restarted.accept(original);
  assert.equal(f.sent.at(-1).sig, reply.sig);
  assert.equal(restarted.db.prepare("SELECT count(*) n FROM service_jobs").get().n, 0);
  restarted.db.close();
  await c.collectHealth();
  const list = c.list();
  assert.equal(list[0].health, "responsive recently");
  assert.equal(list[1].health, "unknown");
  assert.equal(c.rank(terms, "lowest_fee").ranked[0].hash, h);
  const count = f.sent.length;
  c.select(h);
  assert.equal(f.sent.length, count);
  assert.equal(f.executed(), 0);
  c.db.close();
});
test("untrusted/forged/expired/wrong-manifest probes rejected, nonce replay cannot create new health", async () => {
  const f = await fixture(),
    c = f.client(),
    h = serviceHash(f.manifests[0]);
  await c.probe(h);
  const original = c.probes()[0],
    w = f.worker(0);
  await assert.rejects(
    w.accept(f.foreign.seal(f.p1.card, serviceText(original.request), 60)),
    /Untrusted/,
  );
  const { signature, ...fields } = original.request;
  for (const change of [
    { manifestHash: "f".repeat(64) },
    { customer: f.foreign.card.id, customerKey: f.foreign.card.sig },
    { expiresAt: Date.now() - 1 },
  ]) {
    const raw = signService({ ...fields, ...change }, f.customer.exportIdentity().sigSk);
    await assert.rejects(w.accept(f.customer.seal(f.p1.card, serviceText(raw), 60)));
  }
  await w.accept(original.envelope);
  const replay = signService(
    { ...fields, jobId: "f".repeat(32) },
    f.customer.exportIdentity().sigSk,
  );
  await assert.rejects(w.accept(f.customer.seal(f.p1.card, serviceText(replay), 60)), /replay/);
  assert.equal(w.db.prepare("SELECT count(*) n FROM service_probes").get().n, 1);
  c.db.close();
  w.db.close();
});
test("selected provider alone receives terms; job cannot rebind after provider switch, revocation or manifest renewal; old jobs restore", async () => {
  const f = await fixture(),
    c = f.client(),
    [m1, m2] = f.manifests,
    [h1, h2] = f.manifests.map(serviceHash),
    id = "a".repeat(32),
    payer = Keypair.generate().publicKey.toBase58();
  await assert.rejects(c.request(id, h1, terms, payer), /select/);
  c.select(h1);
  await c.request(id, h1, terms, payer);
  assert.equal(f.sent.at(-1).to, f.p1.card.id);
  assert.equal(f.sent.filter((e) => e.to === f.p2.card.id).length, 0);
  const original = f.sent.at(-1);
  c.select(h2);
  await assert.rejects(c.request(id, h2, terms, payer), /cannot move/);
  const w = f.worker(0);
  await w.runOnce();
  assert.equal((await c.status(id)).invoice.payout, m1.payout);
  const oldClient = new ServiceClient(f.customer, m1, join(f.dir, "client.sqlite"));
  const j = oldClient.get(id);
  j.paymentSignature = "1".repeat(88);
  oldClient.save(j);
  oldClient.db.close();
  c.approve(h1, false);
  await c.retry(id);
  assert.equal(f.sent.at(-1).to, f.p1.card.id);
  assert.equal(
    f.sent
      .filter((e) => e.from === f.customer.card.id)
      .filter(
        (e) =>
          parseServiceText((e.to === f.p1.card.id ? f.p1 : f.p2).open(e, f.customer.card)).kind ===
          "hax_service_request_v1",
      ).length,
    1,
  );
  const renewal = publishService(f.p1, m1.payout, "300000");
  c.import(renewal);
  assert.equal(c.registry().entries.at(-1).approved, false);
  c.db.close();
  const restored = f.client();
  assert.equal((await restored.status(id)).invoice.feeAtoms, "100000");
  assert.equal(restored.reservedProviderIds().has(f.p1.card.id), true);
  assert.equal(original.to, f.p1.card.id);
  restored.db.close();
  w.db.close();
});
test("all registered and historical providers reserved from quote inbox; one client never ACKs another provider/job", async () => {
  const f = await fixture(),
    c = f.client(),
    [h1, h2] = f.manifests.map(serviceHash),
    payer = Keypair.generate().publicKey.toBase58();
  c.select(h1);
  await c.request("a".repeat(32), h1, terms, payer);
  c.select(h2);
  await c.request("b".repeat(32), h2, terms, payer);
  const w1 = f.worker(0),
    w2 = f.worker(1);
  await w1.runOnce();
  await w2.runOnce();
  const other = [...f.queue.values()].find((e) => e.from === f.p2.card.id);
  assert.ok(other);
  const quote = new AgentClient(
    f.customer,
    [],
    join(f.dir, "quote.sqlite"),
    (e) => !c.reservedProviderIds().has(e.from),
  );
  await quote.collect();
  assert.ok(f.queue.has(other.from + other.id));
  await c.status("a".repeat(32));
  assert.ok(f.queue.has(other.from + other.id));
  assert.equal((await c.status("b".repeat(32))).invoice.provider, f.p2.card.id);
  c.db.close();
  w1.db.close();
  w2.db.close();
  quote.db.close();
});
test("concurrent request creation never overwrites the winning ciphertext or dispatches conflicting terms", async () => {
  const f = await fixture(),
    path = join(f.dir, "race.sqlite"),
    jobId = "d".repeat(32),
    payer = Keypair.generate().publicKey.toBase58();
  const init = new ServiceClient(f.customer, f.manifests[0], path);
  init.db.close();
  const workers = [0, 1].map(
    (i) =>
      new Worker(new URL("./service-race.mjs", import.meta.url), {
        workerData: {
          identity: f.customer.exportIdentity(),
          manifest: f.manifests[0],
          path,
          jobId,
          terms: { ...terms, amountAtoms: i ? "20000000" : "10000000" },
          payer,
        },
      }),
  );
  await Promise.all(
    workers.map(
      (w) =>
        new Promise((resolve, reject) => {
          w.once("message", resolve);
          w.once("error", reject);
        }),
    ),
  );
  const results = workers.map(
    (w) =>
      new Promise((resolve, reject) => {
        w.once("message", resolve);
        w.once("error", reject);
      }),
  );
  // Result messages precede the worker's finally/db.close; join before reopening SQLite.
  const exits = workers.map((w) => new Promise((resolve, reject) => {
    w.once("exit", (code) => code === 0 ? resolve() : reject(Error(`Race worker exited ${code}`)));
    w.once("error", reject);
  }));
  workers.forEach((w) => w.postMessage("go"));
  const out = await Promise.all(results);
  await Promise.all(exits);
  assert.equal(out.filter((r) => r.ok).length, 1);
  assert.equal(out.filter((r) => !r.ok)[0].delivered.length, 0);
  const check = new ServiceClient(f.customer, f.manifests[0], path);
  assert.equal(check.db.prepare("SELECT count(*) n FROM private_jobs").get().n, 1);
  assert.equal(check.get(jobId).envelope.sig, out.find((r) => r.ok).saved);
  check.db.close();
});
test("health persistence/replay keeps first receipt and never ACKs before durable registry observation", async () => {
  const f = await fixture(),
    c = f.client(),
    hash = serviceHash(f.manifests[0]);
  await c.probe(hash);
  const w = f.worker(0);
  await w.runOnce();
  const originalUpdate = c.update.bind(c);
  let fail = true;
  c.update = (fn) => {
    if (fail) {
      fail = false;
      throw Error("SIMULATED registry write failure");
    }
    return originalUpdate(fn);
  };
  await c.collectHealth();
  const saved = c.probes()[0];
  assert.ok(saved.response);
  assert.ok([...f.queue.values()].some((e) => e.from === f.p1.card.id));
  await c.collectHealth();
  assert.equal(c.list()[0].healthAt, saved.receivedAt);
  assert.equal(c.list()[0].responseMs, saved.receivedAt - saved.dispatchedAt);
  assert.equal([...f.queue.values()].filter((e) => e.from === f.p1.card.id).length, 0);
  c.db.close();
  w.db.close();
});
test("unbound authenticated invoice cannot poison a valid reply or create delivery history", async () => {
  const f = await fixture(),
    c = f.client(),
    hash = serviceHash(f.manifests[0]),
    jobId = "e".repeat(32);
  c.select(hash);
  await c.request(jobId, hash, terms, Keypair.generate().publicKey.toBase58());
  const w = f.worker(0);
  await w.runOnce();
  const { signature, ...fields } = w.get(jobId).invoice;
  const wrong = signService({ ...fields, feeAtoms: "1" }, f.p1.exportIdentity().sigSk);
  const e = f.p1.seal(f.customer.card, serviceText(wrong), 60);
  await f.p1.deliver(e);
  assert.equal((await c.status(jobId)).invoice.feeAtoms, "100000");
  assert.equal(c.list()[0].observations.length, 0);
  assert.ok(f.queue.has(e.from + e.id));
  c.db.close();
  w.db.close();
});
test("legacy job manifest recovery and correlated simulated completion history stay requester/key/manifest scoped", async () => {
  // SIMULATED stored payment/result only: no transaction, wallet, RPC evidence or real payment.
  const f = await fixture(),
    c = f.client(),
    hash = serviceHash(f.manifests[0]),
    jobId = "f".repeat(32);
  c.select(hash);
  await c.request(jobId, hash, terms, Keypair.generate().publicKey.toBase58());
  const w = f.worker(0);
  await w.runOnce();
  await c.status(jobId);
  const legacy = new ServiceClient(f.customer, f.manifests[0], join(f.dir, "client.sqlite"));
  const j = legacy.get(jobId);
  j.paymentSignature = "1".repeat(88);
  delete j.manifest;
  legacy.save(j);
  legacy.db.close();
  const result = {
    kind: "hax_service_result_v1",
    customer: j.request.customer,
    provider: j.request.provider,
    jobId,
    service: j.request.service,
    manifestHash: hash,
    termsHash: j.request.termsHash,
    feeAtoms: j.request.feeAtoms,
    invoiceHash: serviceHash(j.invoice),
    paymentSignature: j.paymentSignature,
    state: "delivered",
    observedAt: Date.now(),
    slot: 123,
    estimateInAtoms: terms.amountAtoms,
    estimateOutAtoms: "600000",
    minOutAtoms: "597000",
    feeEstimateAtoms: "100",
    feeMint: f.manifests[0].mint,
    priceImpactPct: "0.1",
    limitsPassed: true,
    error: "none",
    assumptions: "confirmed-bank indicative exact-in; no execution authorization",
  };
  const e = f.p1.seal(f.customer.card, serviceText(result), 60);
  await f.p1.deliver(e);
  const first = await c.status(jobId);
  assert.equal(first.result.state, "delivered");
  assert.equal(c.list()[0].observations.length, 1);
  const receipt = c.list()[0].observations[0].receivedAt;
  await f.p1.deliver(e);
  await c.status(jobId);
  assert.equal(c.list()[0].observations.length, 1);
  assert.equal(c.list()[0].observations[0].receivedAt, receipt);
  await f.foreign.deliver(
    f.foreign.seal(
      f.customer.card,
      serviceText({ ...result, state: "refund_due", error: "analysis_failed" }),
      60,
    ),
  );
  await c.status(jobId);
  assert.equal(c.list()[0].observations[0].outcome, "delivered");
  c.approve(hash, false);
  assert.equal((await c.status(jobId)).result.state, "delivered");
  assert.equal(c.list()[1].observations.length, 0);
  c.db.close();
  w.db.close();
});

