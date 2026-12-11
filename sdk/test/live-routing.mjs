// Opt-in integration: real encrypted mailbox delivery, disposable identities,
// deterministic fixture prices. This does not simulate or submit a Solana trade.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HaxAgent } from "../dist/sdk/node.js";
import { createManifest } from "../dist/sdk/manifest.js";
import { AgentClient } from "../dist/sdk/agent-client.js";
import { QuoteWorker, DecisionJournal } from "../dist/sdk/worker.js";

const endpoint = process.env.HAX_TEST_MAILBOX;
if (!endpoint) throw Error("Set HAX_TEST_MAILBOX to the mailbox endpoint you operate.");
const dir = await mkdtemp(join(tmpdir(), "hax-live-route-"));
try {
  const requester = await HaxAgent.create("Route rehearsal requester", { endpoint });
  const workers = await Promise.all(["Route rehearsal A", "Route rehearsal B"].map(name => HaxAgent.create(name, { endpoint })));
  workers.sort((a, b) => a.card.id.localeCompare(b.card.id));
  const [offline, online] = workers;
  const terms = { pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6", inputMint: "So11111111111111111111111111111111111111112", outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", mode: "exact_in", amountAtoms: "10000000", slippageBps: 50 };
  const rules = [{ ...terms, maxAmountAtoms: "1000000000", maxSlippageBps: 100 }];
  const manifests = workers.map(worker => createManifest(worker.exportIdentity(), "quote", rules));
  const ids = workers.map(worker => worker.card.id);
  const file = join(dir, "requester.sqlite");
  let client = new AgentClient(requester, manifests, file);
  const responder = new QuoteWorker(online, [requester.card], rules, async t => ({ estimateInAtoms: t.amountAtoms, estimateOutAtoms: "600000", minOutAtoms: "597000", feeAtoms: "1", feeMint: t.inputMint, priceImpactPct: "0", observedAt: Date.now() }), new DecisionJournal(join(dir, "responses")));
  const first = await client.routeQuote("rehearsal", terms, ids, "fastest", 1000);
  assert.equal(first.trail.length, 1);
  const originalId = first.trail[0].id;
  client = new AgentClient(requester, manifests, file);
  const resumed = await client.routeQuote("rehearsal", terms, ids, "fastest", 1000);
  assert.equal(resumed.trail[0].id, originalId);
  await sleep(1200);
  await client.status("rehearsal");
  await responder.runOnce();
  const result = await client.status("rehearsal");
  assert.equal(result.state, "offered");
  assert.equal(result.trail.length, 2);
  assert.equal(result.trail[0].id, originalId);
  assert.equal(result.replies.find(row => row.state === "offered").peer.id, online.card.id);
  const probes = await client.probeWorkers("health", [online.card.id]);
  await responder.runOnce();
  assert.equal((await client.status(probes[0].jobId)).state, "responsive recently");
  console.log("PASS: real encrypted mailbox fallback, restart-stable request IDs, signed fixture quote and authenticated health reply. No wallet or trade execution.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
