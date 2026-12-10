// Opt-in round trip with two disposable SDK identities and read-only RPC.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { HaxAgent } from "../dist/sdk/node.js";
import { PaperWorker } from "../dist/sdk/paper-worker.js";
import { meteoraPricer } from "../dist/sdk/meteora.js";

const endpoint = process.env.HAX_TEST_MAILBOX;
if (!endpoint) throw Error("Set HAX_TEST_MAILBOX to the intended mailbox.");
const trader = await HaxAgent.create("Paper test trader", { endpoint });
const iris = await HaxAgent.create("Paper test Iris", { endpoint });
const worker = new PaperWorker(
  iris,
  [trader.card],
  meteoraPricer(process.env.HAX_SOLANA_RPC_URL),
  ":memory:",
);
const request = trader.seal(
  iris.card,
  {
    kind: "text",
    body: JSON.stringify({
      kind: "paper_sell_v1",
      sol: "0.02",
      floor: "0.01",
      minutes: 1,
    }),
  },
  60,
);
await trader.deliver(request);
const deadline = Date.now() + 120000;
while (Date.now() < deadline) {
  await worker.runOnce();
  const envelopes = await trader.pull();
  if (envelopes.length) {
    const report = trader.open(envelopes[0], iris.card);
    assert.equal(report.kind, "text");
    assert.ok(report.body.includes(request.id));
    assert.match(report.body, /Iris · 100% filled/);
    await trader.ack(envelopes[0]);
    console.log(report.body);
    break;
  }
  await sleep(2000);
}
assert.ok(Date.now() < deadline, "Missing signed scorecard");
