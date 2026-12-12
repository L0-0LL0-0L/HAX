import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HaxAgent } from "../dist/sdk/node.js";
import { createManifest, verifyManifest } from "../dist/sdk/manifest.js";
import { AgentClient } from "../dist/sdk/agent-client.js";
import { PaperWorker } from "../dist/sdk/paper-worker.js";

const terms = { kind: "paper_sell_v1", sol: "1", floor: "100", minutes: 1 };
function mailbox(agent, records) {
  agent.deliver = async (e) => {
    records.set(e.from + "/" + e.id, e);
    return { result: "accepted" };
  };
  agent.pull = async () =>
    [...records.values()].filter((e) => e.to === agent.card.id && e.exp > Date.now());
  agent.ack = async (e) => {
    records.delete(e.from + "/" + e.id);
  };
}
test("signed manifest binds limits and expires", async () => {
  const a = await HaxAgent.create("Iris");
  const m = createManifest(a.exportIdentity(), "paper", []);
  assert.equal(verifyManifest(m).capability, "paper");
  assert.throws(() => verifyManifest({ ...m, capability: "quote" }));
  assert.throws(() =>
    verifyManifest({
      ...m,
      markets: [{ ...m.markets[0], maxAmountAtoms: "1" }],
    }),
  );
  assert.throws(() => verifyManifest(m, m.expiresAt + 1));
});
test("durable retry, worker status and sender isolation", async () => {
  const requester = await HaxAgent.create("Rook"),
    iris = await HaxAgent.create("Iris");
  const records = new Map();
  mailbox(requester, records);
  mailbox(iris, records);
  const dir = await mkdtemp(join(tmpdir(), "hax-client-test-"));
  const manifest = createManifest(iris.exportIdentity(), "paper", []);
  const client = new AgentClient(requester, [manifest], join(dir, "client.sqlite"));
  const first = await client.startPaper("order1", iris.card.id, terms);
  const resumed = new AgentClient(requester, [manifest], join(dir, "client.sqlite"));
  assert.equal(
    (await resumed.startPaper("order1", iris.card.id, terms)).requestId,
    first.requestId,
  );
  await assert.rejects(resumed.startPaper("order1", iris.card.id, { ...terms, sol: "2" }));
  assert.equal(records.size, 1);
  const unavailable = async () => {
    throw Error("offline");
  };
  const worker = new PaperWorker(iris, [requester.card], unavailable, join(dir, "worker.sqlite"));
  await resumed.status("order1");
  await worker.runOnce();
  const answer = await resumed.status("order1", false);
  assert.ok(
    answer.replies.some(
      (r) =>
        r.payload.requestId === first.requestId &&
        ["accepted", "running"].includes(r.payload.state),
    ),
  );
  const stranger = await HaxAgent.create("Stranger");
  mailbox(stranger, records);
  const w2 = new PaperWorker(
    iris,
    [requester.card, stranger.card],
    unavailable,
    join(dir, "worker.sqlite"),
  );
  await stranger.deliver(
    stranger.seal(iris.card, {
      kind: "text",
      body: JSON.stringify({
        kind: "paper_status_request_v1",
        requestId: first.requestId,
      }),
    }),
  );
  await w2.runOnce();
  const response = (await stranger.pull())[0];
  assert.equal(JSON.parse(stranger.open(response, iris.card).body).state, "unknown");
});
test("official MCP client initializes, discovers tools and validates input over stdio", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hax-mcp-test-"));
  const a = await HaxAgent.create("Rook"),
    w = await HaxAgent.create("Iris");
  for (const [file, body] of Object.entries({
    "identity.json": a.exportIdentity(),
    "worker.json": createManifest(w.exportIdentity(), "paper", []),
    "mcp.json": { manifests: ["worker.json"] },
  }))
    await writeFile(join(dir, file), JSON.stringify(body), { mode: 0o600 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../dist/sdk/mcp.js", import.meta.url).pathname, dir],
    stderr: "pipe",
  });
  const client = new Client({ name: "hax-test", version: "1" });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.deepEqual(
      names.sort(),
      [
        "list_workers",
        "request_private_quote",
        "start_paper_order",
        "get_order_status",
        "get_scorecard",
        "probe_workers",
        "route_private_quote",
        "request_private_work",
        "get_private_work_status",
        "get_private_work_result",
        "list_private_work_providers",
        "select_private_work_provider",
        "probe_private_work_provider",
        "collect_private_work_health",
        "rank_private_work_providers",
        "retry_private_work",
      ].sort(),
    );
    assert.ok(!names.some((n) => /sign|wallet|swap|pay.*service/.test(n)));
    const unconfigured = await client.callTool({
      name: "get_private_work_status",
      arguments: { jobId: "a".repeat(32) },
    });
    assert.equal(unconfigured.isError, true);
    const result = await client.callTool({
      name: "list_workers",
      arguments: {},
    });
    assert.equal(JSON.parse(result.content[0].text)[0].id, w.card.id);
    const invalid = await client.callTool({
      name: "start_paper_order",
      arguments: {
        jobId: "a",
        worker: w.card.id,
        sol: "1",
        floor: "1",
        minutes: 0,
      },
    });
    assert.equal(invalid.isError, true);
  } finally {
    await client.close();
  }
});

