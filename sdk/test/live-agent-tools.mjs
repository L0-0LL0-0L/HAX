// Opt-in. Disposable agents, hosted encrypted mailboxes and read-only Meteora quotes.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { HaxAgent } from "../dist/sdk/node.js";
import { createManifest } from "../dist/sdk/manifest.js";
import { AgentClient } from "../dist/sdk/agent-client.js";
import { PaperWorker } from "../dist/sdk/paper-worker.js";
import { meteoraPricer } from "../dist/sdk/meteora.js";

const endpoint = process.env.HAX_TEST_MAILBOX;
if (!endpoint) throw Error("Set HAX_TEST_MAILBOX.");
const requester = await HaxAgent.create("MCP rehearsal requester", {
  endpoint,
});
const worker = await HaxAgent.create("MCP rehearsal Iris", { endpoint });
const client = new AgentClient(
  requester,
  [createManifest(worker.exportIdentity(), "paper", [])],
  ":memory:",
);
const iris = new PaperWorker(
  worker,
  [requester.card],
  meteoraPricer(process.env.HAX_SOLANA_RPC_URL),
  ":memory:",
);
const order = { kind: "paper_sell_v1", sol: "0.02", floor: "0.01", minutes: 1 };
const job = await client.startPaper("live-mcp-001", worker.card.id, order);
assert.equal(
  (await client.startPaper("live-mcp-001", worker.card.id, order)).requestId,
  job.requestId,
);
await iris.runOnce();
await client.status(job.jobId);
await iris.runOnce();
const state = await client.status(job.jobId, false);
assert.ok(["accepted", "running"].includes(state.state));
console.log("Verified worker status:", state.state);
const timeout = Date.now() + 120000;
let completed = false;
while (Date.now() < timeout) {
  await iris.runOnce();
  const result = await client.status(job.jobId, false);
  const card = result.replies.find((r) => r.payload.scorecard)?.payload
    .scorecard;
  if (card) {
    assert.match(card, /Iris · 100% filled/);
    console.log("Verified scorecard for", result.requestId);
    console.log(card);
    completed = true;
    break;
  }
  await sleep(3000);
}
assert.ok(completed, "Missing signed scorecard");
