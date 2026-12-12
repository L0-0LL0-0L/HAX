// SIMULATED clock/mailbox and stored pending-payment marker; real libcrux encrypted jobs/invoices.
// No wallet, RPC, transaction, production identity or external network.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import { Keypair } from "@solana/web3.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HaxAgent } from "../dist/sdk/node.js";
import { ServiceClient } from "../dist/sdk/service-client.js";
import { ServiceProviders } from "../dist/sdk/services.js";
import { ServiceWorker } from "../dist/sdk/service-worker.js";
import { publishService, serviceHash, signService, SERVICE_POOL } from "../dist/sdk/service.js";

const terms = { pool: SERVICE_POOL, direction: "SOL_TO_USDC", amountAtoms: "10000000",
  slippageBps: 50, minOutAtoms: "0", maxImpactBps: 200, maxFeeAtoms: "10000" };

test("official MCP restores expired 0.7 original jobs without trust; ignores expired unregistered 0.8 config", async (t) => {
  const now = Date.now(), before = now - 8 * 86400000;
  let clock = before;
  t.mock.method(Date, "now", () => clock);
  const dir = await mkdtemp(join(tmpdir(), "hax-expired-mcp-"));
  const [customer, provider, other] = await Promise.all(["C", "P", "Other"].map((n) => HaxAgent.create(n)));
  const manifest = publishService(provider, Keypair.generate().publicKey.toBase58(), "100000");
  const unregistered = publishService(other, Keypair.generate().publicKey.toBase58(), "200000");
  const hash = serviceHash(manifest), jobId = "a".repeat(32), path = join(dir, "private-work.sqlite");
  const queue = new Map(), delivered = [];
  for (const a of [customer, provider]) {
    a.deliver = async (e) => { queue.set(e.from + e.id, e); return { result: "accepted", id: e.id }; };
    a.pull = async () => [...queue.values()].filter((e) => e.to === a.card.id);
    a.ack = async (e) => queue.delete(e.from + e.id);
  }
  const client = new ServiceClient(customer, manifest, path);
  const payer = Keypair.generate().publicKey.toBase58();
  await client.request(jobId, terms, payer);
  const worker = new ServiceWorker(provider, manifest, customer.card,
    async () => { throw Error("No analysis"); }, async () => { throw Error("No payment verification"); },
    join(dir, "provider.sqlite"));
  await worker.runOnce();
  assert.equal((await client.status(jobId)).invoice.feeAtoms, "100000");
  const legacy = client.get(jobId);
  delete legacy.manifest;
  // Only a simulated durable pending marker, never a payment or fabricated payment proof.
  legacy.paymentSignature = "1".repeat(88);
  delete legacy.status;
  delete legacy.notice;
  client.db.prepare("DELETE FROM private_inbox WHERE json_extract(payload,'$.kind')='hax_service_notice_v1'").run();
  client.save(legacy);
  client.db.close(); worker.db.close();
  const store = new ServiceProviders(customer, path);
  store.db.exec("DELETE FROM private_registry");
  clock = now;
  assert.throws(() => store.import(manifest), /expired/);
  assert.throws(() => store.restoreHistorical({ ...manifest, feeAtoms: "1" }));
  const { signature, ...body } = manifest;
  assert.throws(() => store.restoreHistorical(signService({ ...body, feeAtoms: "1" }, provider.exportIdentity().sigSk)), /No persisted/);
  assert.throws(() => store.restoreHistorical(unregistered), /No persisted/);
  assert.throws(() => store.restoreHistorical(signService({ ...body, card: other.card }, other.exportIdentity().sigSk)), /No persisted/);
  const foreign = new ServiceProviders(other, path);
  assert.throws(() => foreign.restoreHistorical(manifest), /No persisted/);
  foreign.db.close();
  // A changed customer/key/hash in a persisted row cannot be blessed by recovery.
  for (const change of [
    { customer: other.card.id, customerKey: other.card.sig },
    { manifestHash: "f".repeat(64) },
    { feeAtoms: "1" },
  ]) {
    const { signature: requestSignature, ...requestBody } = legacy.request;
    const altered = { ...legacy, request: signService({ ...requestBody, ...change },
      (change.customer ? other : customer).exportIdentity().sigSk) };
    store.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(altered), jobId);
    assert.throws(() => store.restoreHistorical(manifest));
  }
  const badEnvelope = { ...legacy, envelope: { ...legacy.envelope, ct: "AAAA" } };
  store.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(badEnvelope), jobId);
  assert.throws(() => store.restoreHistorical(manifest), /binding/);
  store.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(legacy), jobId);
  const badInvoice = { ...legacy, invoice: { ...legacy.invoice, feeAtoms: "1" } };
  store.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(badInvoice), jobId);
  assert.throws(() => store.restoreHistorical(manifest));
  assert.equal(JSON.parse(store.db.prepare("SELECT value FROM private_jobs WHERE job=?").get(jobId).value).manifest, undefined);
  store.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(legacy), jobId);
  store.db.exec("DROP TABLE private_registry"); // 0.7 had no multi-provider registry at all.
  store.db.close();

  const server = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    const input = JSON.parse(text);
    res.setHeader("content-type", "application/json");
    if (input.op === "pull") res.end(JSON.stringify({ envelopes: [] }));
    else if (input.op === "put") {
      delivered.push(input.envelope);
      res.end(JSON.stringify({ result: "accepted", id: input.envelope.id }));
    } else res.end(JSON.stringify({ result: "acknowledged" }));
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const endpoint = `http://127.0.0.1:${server.address().port}/mailbox`;
  for (const [file, value] of Object.entries({
    "identity.json": customer.exportIdentity(), "original.json": manifest,
    "expired-unused.json": unregistered,
    "mcp.json": { manifests: [], serviceManifest: "original.json",
      serviceManifests: ["expired-unused.json"], serviceApprovals: [hash, serviceHash(unregistered)], endpoint },
  })) await writeFile(join(dir, file), JSON.stringify(value), { mode: 0o600 });

  async function start() {
    const transport = new StdioClientTransport({ command: process.execPath,
      args: [fileURLToPath(new URL("../dist/sdk/mcp.js", import.meta.url)), dir], stderr: "pipe" });
    transport.stderr?.on("data", (data) => process.stderr.write(data));
    const mcp = new Client({ name: "migration-regression", version: "1" });
    try { await mcp.connect(transport); } catch (error) { await mcp.close(); throw error; }
    return mcp;
  }
  let mcp = await start();
  try {
    const call = (name, args = {}) => mcp.callTool({ name, arguments: args });
    assert.deepEqual(JSON.parse((await call("list_private_work_providers")).content[0].text), []);
    const status = await call("get_private_work_status", { jobId });
    assert.ok(!status.isError, status.content[0].text);
    assert.equal(JSON.parse(status.content[0].text).state, "payment_verification_pending");
    assert.deepEqual(JSON.parse(status.content[0].text).invoice, legacy.invoice);
    assert.ok(!(await call("retry_private_work", { jobId })).isError);
    for (const [name, args] of [
      ["request_private_work", { jobId: "b".repeat(32), manifestHash: hash, terms, payer }],
      ["probe_private_work_provider", { manifestHash: hash }],
      ["select_private_work_provider", { manifestHash: hash }],
    ]) assert.equal((await call(name, args)).isError, true);
    assert.ok(delivered.every((e) => e.to === provider.card.id));
    assert.ok(delivered.every((e) => JSON.parse(provider.open(e, customer.card).body).kind === "hax_service_status_v1"));
  } finally { await mcp.close(); }
  const restored = new ServiceProviders(customer, path);
  const saved = JSON.parse(restored.db.prepare("SELECT value FROM private_jobs WHERE job=?").get(jobId).value);
  for (const key of ["request", "invoice", "envelope", "paymentSignature"])
    assert.deepEqual(saved[key], legacy[key]);
  assert.deepEqual(saved.manifest, manifest);
  assert.equal(restored.reservedProviderIds().has(provider.card.id), true);
  assert.equal(restored.registry().selected, undefined);
  assert.throws(() => restored.approve(hash));
  await assert.rejects(restored.probe(hash));
  await assert.rejects(restored.request("c".repeat(32), hash, terms, payer));
  // Even a restored job with no payment evidence cannot create a new payment through recovery.
  const unpaid = { ...saved, request: saved.request };
  delete unpaid.paymentSignature;
  restored.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(unpaid), jobId);
  await assert.rejects(restored.recordPayment(jobId, "2".repeat(88)));
  const direct = new ServiceClient(customer, manifest, path);
  await assert.rejects(direct.recordPayment(jobId, "2".repeat(88)), /expired/);
  direct.db.close();
  restored.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(saved), jobId);
  restored.db.close();
  mcp = await start();
  try {
    const retried = await mcp.callTool({ name: "retry_private_work", arguments: { jobId } });
    assert.ok(!retried.isError, retried.content[0].text);
    assert.deepEqual(JSON.parse(retried.content[0].text).invoice, legacy.invoice);
  } finally { await mcp.close(); }
  // Expired unrelated 0.8 entries alone must not block startup or become imported/approved.
  await writeFile(join(dir, "mcp.json"), JSON.stringify({ manifests: [],
    serviceManifests: ["expired-unused.json"], serviceApprovals: [serviceHash(unregistered)], endpoint }));
  mcp = await start();
  try {
    assert.deepEqual(JSON.parse((await mcp.callTool({ name: "list_private_work_providers", arguments: {} })).content[0].text), []);
  } finally { await mcp.close(); }
});

test("current legacy config preserves explicit approval/selection, expired imports and approvals remain strict", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hax-current-mcp-"));
  const [customer, provider] = await Promise.all(["C", "P"].map((n) => HaxAgent.create(n)));
  const manifest = publishService(provider, Keypair.generate().publicKey.toBase58(), "100000");
  const hash = serviceHash(manifest);
  for (const [file, value] of Object.entries({ "identity.json": customer.exportIdentity(),
    "manifest.json": manifest, "mcp.json": { manifests: [], serviceManifest: "manifest.json" } }))
    await writeFile(join(dir, file), JSON.stringify(value), { mode: 0o600 });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [fileURLToPath(new URL("../dist/sdk/mcp.js", import.meta.url)), dir], stderr: "pipe" });
  const mcp = new Client({ name: "current-migration", version: "1" });
  try {
    await mcp.connect(transport);
    const listed = await mcp.callTool({ name: "list_private_work_providers", arguments: {} });
    const [entry] = JSON.parse(listed.content[0].text);
    assert.equal(entry.hash, hash); assert.equal(entry.approved, true); assert.equal(entry.selected, true);
  } finally { await mcp.close(); }
  const store = new ServiceProviders(customer, join(dir, "private-work.sqlite"));
  const originalNow = Date.now;
  try {
    Date.now = () => manifest.expiresAt + 1;
    assert.throws(() => store.import(manifest), /expired/);
    assert.throws(() => store.approve(hash), /expired/);
    assert.throws(() => store.select(hash), /expired/);
  } finally { Date.now = originalNow; store.db.close(); }
});
