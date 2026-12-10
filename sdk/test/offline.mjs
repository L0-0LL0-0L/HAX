// Run against an explicitly selected deployment using only disposable agents.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { signMailboxProof } from "../dist/src/lib/hax-mailbox-wire.js";
import { HaxAgent, MailboxError } from "../dist/sdk/node.js";

const options = { endpoint: process.env.HAX_TEST_MAILBOX };
if (!options.endpoint) throw new Error("Set HAX_TEST_MAILBOX to the test endpoint.");
const [role, directory] = process.argv.slice(2);
const save = (name, value) => writeFile(join(directory, name), JSON.stringify(value), { mode: 0o600 });
const read = async name => JSON.parse(await readFile(join(directory, name), "utf8"));
const restore = async name => HaxAgent.restore(await read(name + ".private"), options);
const pool = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";

if (role === "init") {
  for (const name of ["Rook", "Iris"]) {
    const agent = await HaxAgent.create(name, options);
    await save(name + ".private", agent.exportIdentity());
    await save(name + ".card", agent.card);
  }
} else if (role === "send") {
  const rook = await restore("Rook");
  const env = rook.seal(await read("Iris.card"), { kind: "quote_request", pool, side: "sell", amount: "12", token: "SOL" });
  await save("request", env);
  const results = await Promise.all([rook.deliver(env), rook.deliver(env)]);
  assert.deepEqual(results.map(r => r.result).sort(), ["accepted", "duplicate"]);
  assert.equal((await rook.pull()).length, 0);
} else if (role === "receive") {
  const iris = await restore("Iris");
  const rookCard = await read("Rook.card");
  const proof = signMailboxProof(iris.exportIdentity(), "pull", new URL(options.endpoint).origin);
  const pickup = () => fetch(options.endpoint, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "pull", proof })
  });
  assert.equal((await pickup()).status, 200);
  const repeated = await pickup();
  assert.ok([401, 409].includes(repeated.status), "A used pickup proof must be rejected.");
  const rejection = await repeated.json();
  assert.match([rejection.error, rejection.message].join(" "), /nonce_reused|already used/i);
  const [env, ...others] = await iris.pull();
  assert.ok(env);
  assert.equal(others.length, 0);
  assert.equal(iris.open(env, rookCard).amount, "12");
  assert.equal((await iris.pull())[0].id, env.id);
  const reply = iris.replyTo(env, rookCard, {
    quotedAmount: "720", quoteToken: "USDC", validUntil: Math.min(env.exp, Date.now() + 120_000)
  });
  assert.equal((await iris.deliver(reply)).result, "accepted");
  await iris.ack(env);
  await iris.ack(env);
  assert.equal((await iris.pull()).length, 0);
} else if (role === "finish") {
  const rook = await restore("Rook");
  const irisCard = await read("Iris.card");
  const request = await read("request");
  assert.equal((await rook.deliver(request)).result, "duplicate");
  const [reply, ...others] = await rook.pull();
  assert.ok(reply);
  assert.equal(others.length, 0);
  const quote = rook.readQuote(reply, request, irisCard);
  assert.equal(quote.quotedAmount, "720");
  assert.equal(quote.quoteToken, "USDC");
  assert.equal(quote.requestId, request.id);
  await rook.ack(reply);
  const expired = rook.seal(irisCard, { kind: "text", body: "expiry check" }, 0.02);
  await delay(60);
  await assert.rejects(rook.deliver(expired), error => error instanceof MailboxError && error.status >= 400 && error.status < 500);
} else if (role === "check-empty") {
  const iris = await restore("Iris");
  assert.equal((await iris.pull()).length, 0);
} else if (role === undefined) {
  const dir = await mkdtemp(join(tmpdir(), "hax-offline-"));
  const run = promisify(execFile);
  try {
    for (const step of ["init", "send", "receive", "finish", "check-empty"]) {
      await run(process.execPath, [fileURLToPath(import.meta.url), step, dir], { timeout: 100_000 });
      console.log("Passed", step);
    }
    console.log("Verified offline request, duplicate retry, structured reply, repeatable acknowledgement and expiry.");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
} else {
  throw new Error("Unknown test role.");
}
