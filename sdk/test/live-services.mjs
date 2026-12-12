// Opt-in REAL hosted-mailbox transport, DISPOSABLE UNFUNDED identities. No simulated payment is sent.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HaxAgent } from "../dist/sdk/node.js";
import { ServiceProviders } from "../dist/sdk/services.js";
import { ServiceWorker } from "../dist/sdk/service-worker.js";
import { publishService, serviceHash, SERVICE_POOL } from "../dist/sdk/service.js";
import { Keypair } from "@solana/web3.js";
const endpoint = process.env.HAX_TEST_MAILBOX;
if (!endpoint) throw Error("Set HAX_TEST_MAILBOX to the intended hosted mailbox.");
const dir = await mkdtemp(join(tmpdir(), "hax-live-services-"));
const agents = await Promise.all(
  ["UNFUNDED requester", "UNFUNDED provider 1", "UNFUNDED provider 2"].map((n) =>
    HaxAgent.create(n, { endpoint }),
  ),
);
const [customer, ...providers] = agents;
const manifests = providers.map((p, i) =>
  publishService(p, Keypair.generate().publicKey.toBase58(), String((i + 1) * 100000)),
);
// Public fixture artifacts only; identity secrets are never written into the app or output.
await writeFile(join(dir, "manifests.json"), JSON.stringify(manifests));
let analysisCalls = 0,
  paymentCalls = 0;
const worker = (index) =>
  new ServiceWorker(
    providers[index],
    manifests[index],
    customer.card,
    async () => {
      analysisCalls++;
      throw Error("Unfunded check cannot execute analysis");
    },
    async () => {
      paymentCalls++;
      throw Error("Unfunded check cannot verify payment");
    },
    join(dir, `worker${index}.sqlite`),
  );
let client = new ServiceProviders(customer, join(dir, "customer.sqlite"));
const hashes = manifests.map(serviceHash);
for (const m of manifests) {
  client.import(m);
  client.approve(serviceHash(m));
}
const probes = [];
for (const hash of hashes) {
  const q = await client.probe(hash);
  const saved = client.probes().find((p) => p.request.jobId === q.probeId);
  await client.probe(hash, q.probeId);
  assert.deepEqual(
    client.probes().find((p) => p.request.jobId === q.probeId).envelope,
    saved.envelope,
  );
  probes.push(saved);
}
client.db.close();
client = new ServiceProviders(customer, join(dir, "customer.sqlite"));
for (const p of probes)
  assert.deepEqual(
    client.probes().find((q) => q.request.jobId === p.request.jobId).envelope,
    p.envelope,
  );
for (let i = 0; i < 2; i++) {
  const w = worker(i);
  await w.runOnce();
  w.db.close();
}
await client.collectHealth();
for (const hash of hashes)
  assert.equal(client.list().find((e) => e.hash === hash).health, "responsive recently");
// Restart the real worker store and redeliver original probe directly to test persisted same response bytes.
for (let i = 0; i < 2; i++) {
  const w = worker(i),
    before = w.db
      .prepare("SELECT envelope FROM service_probes WHERE id=?")
      .get(probes[i].request.jobId).envelope;
  await w.accept(probes[i].envelope);
  assert.equal(
    w.db.prepare("SELECT envelope FROM service_probes WHERE id=?").get(probes[i].request.jobId)
      .envelope,
    before,
  );
  assert.equal(w.db.prepare("SELECT count(*) n FROM service_jobs").get().n, 0);
  w.db.close();
}
await client.collectHealth();
client.select(hashes[1]);
const jobId = "c".repeat(32),
  payer = Keypair.generate().publicKey.toBase58();
const terms = {
  pool: SERVICE_POOL,
  direction: "SOL_TO_USDC",
  amountAtoms: "10000000",
  slippageBps: 50,
  minOutAtoms: "0",
  maxImpactBps: 200,
  maxFeeAtoms: "1000000",
};
await client.request(jobId, hashes[1], terms, payer);
const original = JSON.parse(
  client.db.prepare("SELECT value FROM private_jobs WHERE job=?").get(jobId).value,
).envelope;
await client.request(jobId, hashes[1], terms, payer);
assert.deepEqual(
  JSON.parse(client.db.prepare("SELECT value FROM private_jobs WHERE job=?").get(jobId).value)
    .envelope,
  original,
);
let selected = worker(1);
await selected.runOnce();
const invoiceSignature = selected.get(jobId).invoice.signature;
selected.db.close();
selected = worker(1);
await selected.accept(original);
assert.equal(selected.get(jobId).invoice.signature, invoiceSignature);
selected.db.close();
const unselected = worker(0);
await unselected.runOnce();
assert.equal(unselected.db.prepare("SELECT count(*) n FROM service_jobs").get().n, 0);
unselected.db.close();
const invoice = await client.status(jobId);
assert.equal(invoice.invoice.provider, providers[1].card.id);
assert.equal(invoice.invoice.feeAtoms, "200000");
client.db.close();
client = new ServiceProviders(customer, join(dir, "customer.sqlite"));
assert.equal((await client.status(jobId)).invoice.signature, invoiceSignature);
assert.equal(analysisCalls, 0);
assert.equal(paymentCalls, 0);
client.db.close();
// Explicitly drain remaining disposable replies only. No real operator identity is used.
for (const a of agents) for (const e of await a.pull()) await a.ack(e);
console.log(
  JSON.stringify({
    check: "REAL hosted-mailbox / DISPOSABLE UNFUNDED",
    providers: 2,
    requesters: 1,
    health: "correlated replies, same-byte retry and restart",
    invoice: "selected provider only, immutable retry/restart",
    analysisCalls,
    paymentCalls,
    artifacts: dir,
  }),
);

