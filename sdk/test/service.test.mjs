// SIMULATED payment/RPC evidence ONLY. Real libcrux envelope encryption, disposable unfunded keys.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Transaction } from "@solana/web3.js";
import { HaxAgent } from "../dist/sdk/node.js";
import {
  publishService,
  serviceHash,
  signService,
  serviceText,
  bindRequest,
  SERVICE_POOL,
  SERVICE_USDC,
} from "../dist/sdk/service.js";
import { ServiceClient } from "../dist/sdk/service-client.js";
import { ServiceWorker } from "../dist/sdk/service-worker.js";
import { AgentClient } from "../dist/sdk/agent-client.js";
import { paymentInstructions } from "../dist/src/lib/service-payment.js";
import { associatedAddress, signatureText } from "../dist/src/lib/mainnet-trade.js";
const terms = {
  pool: SERVICE_POOL,
  direction: "SOL_TO_USDC",
  amountAtoms: "10000000",
  slippageBps: 50,
  minOutAtoms: "500000",
  maxImpactBps: 100,
  maxFeeAtoms: "10000",
};
function bus(agents) {
  const messages = new Map(),
    sent = [];
  for (const a of agents) {
    a.deliver = async (e) => {
      messages.set(e.from + "/" + e.id, e);
      sent.push(e);
      return { result: "accepted", id: e.id };
    };
    a.pull = async () => [...messages.values()].filter((e) => e.to === a.card.id);
    a.ack = async (e) => messages.delete(e.from + "/" + e.id);
  }
  return { messages, sent };
}
async function fixture(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "hax-service-")),
    [customer, provider, eve] = await Promise.all(["C", "P", "E"].map((n) => HaxAgent.create(n))),
    payer = Keypair.generate(),
    payout = Keypair.generate(),
    manifest = publishService(provider, payout.publicKey.toBase58(), "100000"),
    transport = bus([customer, provider, eve]);
  let executions = 0,
    evidence,
    crash = false;
  const client = () => new ServiceClient(customer, manifest, join(dir, "client.sqlite"));
  const worker = () =>
    new ServiceWorker(
      provider,
      manifest,
      customer.card,
      async () => {
        executions++;
        if (options.fail) throw Error("fixture failure");
        return {
          estimateInAtoms: terms.amountAtoms,
          estimateOutAtoms: "600000",
          minOutAtoms: "597000",
          feeAtoms: "100",
          feeMint: SERVICE_USDC,
          priceImpactPct: "0.1",
          observedAt: Date.now(),
          ...(options.noSlot ? {} : { snapshotSlot: 12345 }),
        };
      },
      async () => {
        if (!evidence) throw Error("not finalized fixture");
        return evidence;
      },
      join(dir, "worker.sqlite"),
      () => {
        if (options.crash && !crash) {
          crash = true;
          throw Error("SIMULATED crash after finalized payment saved");
        }
      },
    );
  function pay(i) {
    const tx = new Transaction({
      feePayer: payer.publicKey,
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 100,
    }).add(...paymentInstructions(i, true));
    tx.partialSign(payer);
    const signature = signatureText(tx.signature),
      keys = tx.compileMessage().accountKeys.map((k) => k.toBase58()),
      src = keys.indexOf(associatedAddress(payer.publicKey, SERVICE_USDC).toBase58()),
      dst = keys.indexOf(associatedAddress(payout.publicKey, SERVICE_USDC).toBase58());
    const bal = (n, owner, amount) => ({
      accountIndex: n,
      owner,
      mint: SERVICE_USDC,
      uiTokenAmount: { amount, decimals: 6 },
    });
    evidence = {
      signature,
      finalized: true,
      err: null,
      blockTime: Math.ceil(i.issuedAt / 1000),
      transaction: tx,
      keys,
      pre: [bal(src, i.payer, "200000")],
      post: [bal(src, i.payer, "100000"), bal(dst, i.payout, "100000")],
    };
    return signature;
  }
  return {
    dir,
    customer,
    provider,
    eve,
    payer,
    payout,
    manifest,
    client,
    worker,
    transport,
    pay,
    executions: () => executions,
    setEvidence: (e) => {
      evidence = e;
    },
    evidence: () => evidence,
  };
}
async function invoice(f, id = "a".repeat(32)) {
  await f.client().request(id, terms, f.payer.publicKey.toBase58());
  await f.worker().runOnce();
  return (await f.client().status(id)).invoice;
}
test("durable immutable encrypted request/invoice, no paid work before independently verified payment, delivery retries same report", async () => {
  const f = await fixture(),
    id = "a".repeat(32),
    i = await invoice(f, id);
  assert.equal(f.executions(), 0);
  const request = f.client().get(id).envelope;
  await f.client().request(id, terms, f.payer.publicKey.toBase58());
  assert.equal(f.client().get(id).envelope.id, request.id);
  await assert.rejects(
    f.client().request(id, { ...terms, amountAtoms: "1" }, i.payer),
    /immutable/,
  );
  assert.equal(f.client().get(id).invoice.signature, i.signature);
  const signature = f.pay(i);
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  const result = await f.client().status(id);
  assert.equal(result.state, "delivered");
  assert.equal(result.result.limitsPassed, true);
  assert.equal(result.result.slot, 12345);
  assert.equal(f.executions(), 1);
  const worker = f.worker(),
    saved = worker.get(id).resultEnvelope;
  await f.client().recordPayment(id, signature);
  await worker.runOnce();
  assert.equal(f.executions(), 1);
  assert.equal(worker.get(id).resultEnvelope.sig, saved.sig);
  assert.ok(f.transport.sent.filter((e) => e.id === saved.id).length >= 2);
  assert.equal(worker.db.prepare("SELECT count(*) n FROM service_payments").get().n, 1);
});
test("failed/unfinalized/wrong owner/mint/fee payments rejected; proof replay cannot pay another job/customer", async () => {
  const f = await fixture(),
    id = "b".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i),
    good = f.evidence();
  for (const e of [
    { ...good, finalized: false },
    { ...good, err: "failed" },
    { ...good, post: good.post.map((b) => ({ ...b, mint: "wrong" })) },
    { ...good, post: good.post.map((b) => ({ ...b, owner: i.payer })) },
  ]) {
    f.setEvidence(e);
    await f.client().recordPayment(id, signature);
    await f.worker().runOnce();
    assert.equal(f.executions(), 0);
    assert.equal(f.worker().get(id).state, "awaiting_payment");
  }
  f.setEvidence(good);
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  assert.equal(f.executions(), 1);
  const id2 = "c".repeat(32),
    i2 = await invoice(f, id2);
  await f.client().recordPayment(id2, signature);
  await f.worker().runOnce();
  assert.equal(f.worker().get(id2).state, "awaiting_payment");
  const eveWorker = new ServiceWorker(
    f.provider,
    f.manifest,
    f.eve.card,
    async () => {
      throw Error();
    },
    async () => good,
    join(f.dir, "worker.sqlite"),
  );
  assert.throws(() => eveWorker.get(id), /another customer/);
  const j = f.client().get(id);
  await assert.rejects(
    f.worker().accept(f.eve.seal(f.provider.card, serviceText(j.request), 86400)),
    /Untrusted/,
  );
});
test("crash after finalized payment resumes without second charge; paid analysis failure remains refund_due and saved", async () => {
  const f = await fixture({ crash: true }),
    id = "d".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i);
  await f.client().recordPayment(id, signature);
  const proof = (await f.provider.pull()).find((e) => {
    try {
      return f.provider.open(e, f.customer.card).body.includes("hax_service_payment_v1");
    } catch {
      return false;
    }
  });
  await assert.rejects(f.worker().accept(proof), /SIMULATED crash/);
  assert.equal(f.worker().get(id).state, "paid");
  assert.equal(f.executions(), 0);
  await f.worker().runOnce();
  assert.equal(f.executions(), 1);
  assert.equal((await f.client().status(id)).state, "delivered");
  assert.equal(f.worker().db.prepare("SELECT count(*) n FROM service_payments").get().n, 1);
  const failed = await fixture({ fail: true }),
    badId = "e".repeat(32),
    badInvoice = await invoice(failed, badId);
  await failed.client().recordPayment(badId, failed.pay(badInvoice));
  await failed.worker().runOnce();
  const r = await failed.client().status(badId);
  assert.equal(r.state, "refund_due");
  assert.equal(r.result.error, "analysis_failed");
  await failed.worker().runOnce();
  assert.equal(failed.executions(), 1);
});
test("customer saved original terms signature, manifest/invoice expiry and fee/payout changes fail closed", async () => {
  const f = await fixture(),
    id = "f".repeat(32),
    i = await invoice(f, id),
    c = f.client(),
    j = c.get(id);
  j.request.terms.amountAtoms = "1";
  assert.throws(() => c.save(j), /immutable/);
  c.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(j), id);
  assert.throws(() => f.client().get(id), /signature/);
  const changed = { ...f.manifest, feeAtoms: "1" };
  assert.throws(() => new ServiceClient(f.customer, changed, ":memory:"), /signature/);
  const changedPayout = { ...f.manifest, payout: f.payer.publicKey.toBase58() };
  assert.throws(() => new ServiceClient(f.customer, changedPayout, ":memory:"), /signature/);
  const stale = signService(
    { ...f.manifest, signature: undefined, expiresAt: Date.now() - 1 },
    f.provider.exportIdentity().sigSk,
  );
  assert.throws(() => new ServiceClient(f.customer, stale, ":memory:"));
});
test("transient RPC failure persists proof and automatically recovers after restart, without another charge", async () => {
  const f = await fixture(),
    id = "1".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i),
    good = f.evidence();
  f.setEvidence(null);
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  assert.equal(f.worker().get(id).state, "awaiting_payment");
  assert.equal(f.worker().get(id).proof.signature, signature);
  assert.equal(f.executions(), 0);
  f.setEvidence(good);
  await f.worker().runOnce();
  assert.equal(f.executions(), 1);
  assert.equal((await f.client().status(id)).state, "delivered");
});
test("concurrent late verification failure cannot erase a completed job or stable result ciphertext", async () => {
  const f = await fixture(),
    id = "2".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i);
  await f.client().recordPayment(id, signature);
  const proof = (await f.provider.pull()).find((e) => {
    try {
      return f.provider.open(e, f.customer.card).body.includes("hax_service_payment_v1");
    } catch {
      return false;
    }
  });
  let reject;
  const slow = f.worker();
  slow.evidence = () =>
    new Promise((_, r) => {
      reject = r;
    });
  const pending = slow.accept(proof);
  await new Promise((r) => setImmediate(r));
  await f.worker().accept(proof);
  const good = f.worker().get(id);
  assert.equal(good.state, "delivered");
  reject(Error("temporary RPC failure"));
  await pending;
  assert.equal(f.worker().get(id).state, "delivered");
  assert.equal(f.worker().get(id).resultEnvelope.sig, good.resultEnvelope.sig);
  assert.equal(f.executions(), 1);
});
test("invoice/result inbox order and expired transport recover immutable body after long outage", async (t) => {
  const f = await fixture(),
    id = "3".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i);
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  const saved = f.worker().get(id).resultEnvelope;
  const client = f.client(),
    j = client.get(id);
  delete j.invoice;
  assert.throws(() => client.save(j), /Immutable invoice/);
  // Deliberate fixture-only local corruption to exercise out-of-order restoration.
  client.db.prepare("UPDATE private_jobs SET value=? WHERE job=?").run(JSON.stringify(j), id);
  const invoices = f.transport.sent.filter((e) => {
    try {
      return f.customer.open(e, f.provider.card).body.includes("hax_service_invoice_v1");
    } catch {
      return false;
    }
  });
  const result = (await f.customer.pull()).find((e) => {
    try {
      return f.customer.open(e, f.provider.card).body.includes("hax_service_result_v1");
    } catch {
      return false;
    }
  });
  client.db.prepare("DELETE FROM private_inbox").run();
  f.transport.messages.clear();
  f.transport.messages.set(result.id, result);
  f.transport.messages.set(invoices[0].id, invoices[0]);
  assert.equal((await client.status(id)).state, "delivered");
  const originalNow = Date.now;
  Date.now = () => originalNow() + 8 * 86400000;
  t.after(() => {
    Date.now = originalNow;
  });
  await f.worker().runOnce();
  const renewed = f.worker().get(id);
  assert.equal(serviceHash(renewed.result), serviceHash(f.worker().get(id).result));
  assert.notEqual(renewed.resultEnvelope.sig, saved.sig);
  assert.equal(renewed.invoice.requestId, i.requestId);
  assert.equal((await f.client().status(id)).state, "delivered");
  assert.equal(f.executions(), 1);
  await assert.rejects(f.client().request("4".repeat(32), terms, i.payer), /expired/);
});
test("paid quote with failed user limits is an honest delivered report, never a trade authorization", async () => {
  const f = await fixture(),
    id = "5".repeat(32);
  await f
    .client()
    .request(id, { ...terms, minOutAtoms: "999999999" }, f.payer.publicKey.toBase58());
  await f.worker().runOnce();
  const i = (await f.client().status(id)).invoice;
  await f.client().recordPayment(id, f.pay(i));
  await f.worker().runOnce();
  const r = (await f.client().status(id)).result;
  assert.equal(r.state, "delivered");
  assert.equal(r.limitsPassed, false);
  assert.match(r.assumptions, /no execution authorization/);
});

test("exact finalized payment after invoice expiry is atomically refund_due/payment_expired and never runs analysis", async () => {
  const f = await fixture(),
    id = "6".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i);
  f.setEvidence({ ...f.evidence(), blockTime: Math.ceil(i.expiresAt / 1000) + 30 });
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  const r = await f.client().status(id);
  assert.equal(r.state, "refund_due");
  assert.equal(r.result.error, "payment_expired");
  assert.equal(f.executions(), 0);
  await f.worker().runOnce();
  assert.equal(f.executions(), 0);
  assert.equal(f.worker().get(id).state, "refund_due");
  assert.equal(f.worker().db.prepare("SELECT count(*) n FROM service_payments").get().n, 1);
});
test("timely on-chain payment reported after invoice expiry recovers by chain blockTime, not proof submittedAt", async (t) => {
  const f = await fixture(),
    id = "7".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i);
  const originalNow = Date.now;
  Date.now = () => originalNow() + 20 * 60000;
  t.after(() => {
    Date.now = originalNow;
  });
  assert.ok(Date.now() > i.expiresAt);
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  const r = await f.client().status(id);
  assert.equal(r.state, "delivered");
  assert.equal(f.executions(), 1);
});
test("invalid or non-finalized evidence after expiry stays unverified, never refund_due", async (t) => {
  const f = await fixture(),
    id = "8".repeat(32),
    i = await invoice(f, id),
    signature = f.pay(i);
  f.setEvidence({
    ...f.evidence(),
    finalized: false,
    blockTime: Math.ceil(i.expiresAt / 1000) + 30,
  });
  await f.client().recordPayment(id, signature);
  await f.worker().runOnce();
  assert.equal(f.worker().get(id).state, "awaiting_payment");
  assert.equal(f.worker().get(id).result, undefined);
  assert.equal(f.executions(), 0);
});
test("pricing without a positive bank snapshot slot is a recoverable refund_due analysis failure, not a fabricated slot", async () => {
  const f = await fixture({ noSlot: true }),
    id = "9".repeat(32),
    i = await invoice(f, id);
  await f.client().recordPayment(id, f.pay(i));
  await f.worker().runOnce();
  const r = await f.client().status(id);
  assert.equal(r.state, "refund_due");
  assert.equal(r.result.error, "analysis_failed");
  assert.equal(r.result.slot, 0);
});
test("shared MCP inbox: AgentClient.collect leaves provider service replies un-ACKed for ServiceClient", async () => {
  const f = await fixture(),
    id = "0".repeat(32);
  await f.client().request(id, terms, f.payer.publicKey.toBase58());
  await f.worker().runOnce();
  const before = [...f.transport.messages.values()].filter(
    (e) => e.to === f.customer.card.id && e.from === f.provider.card.id,
  ).length;
  assert.ok(before > 0);
  const quotes = new AgentClient(
    f.customer,
    [],
    join(f.dir, "jobs.sqlite"),
    (e) => e.from !== f.provider.card.id,
  );
  await quotes.collect();
  assert.equal(
    [...f.transport.messages.values()].filter(
      (e) => e.to === f.customer.card.id && e.from === f.provider.card.id,
    ).length,
    before,
  );
  assert.ok((await f.client().status(id)).invoice);
});

