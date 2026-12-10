import assert from "node:assert/strict";
import { test } from "node:test";
import { HaxAgent } from "../dist/sdk/node.js";

const pool = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
const task = { kind: "quote_request", pool, side: "sell", amount: "12", token: "SOL" };
const [rook, iris, other] = await Promise.all(["Rook", "Iris", "Other"].map(name => HaxAgent.create(name)));

test("a restored agent can open the original envelope and return a structured quote", async () => {
  const request = rook.seal(iris.card, task);
  const restarted = await HaxAgent.restore(iris.exportIdentity());
  assert.deepEqual(restarted.open(request, rook.card), task);
  assert.throws(() => other.open(request, rook.card));
  const terms = { quotedAmount: "720", quoteToken: "USDC", validUntil: Date.now() + 60_000 };
  const reply = restarted.replyTo(request, rook.card, terms);
  assert.equal(reply.exp, terms.validUntil);
  assert.deepEqual(rook.readQuote(reply, request, iris.card), { kind: "quote_reply", requestId: request.id, ...terms });
  const differentRequest = rook.seal(iris.card, task);
  assert.throws(() => rook.readQuote(reply, differentRequest, iris.card), /match/);
  assert.throws(() => rook.readQuote(reply, request, other.card));
});

test("refuses stale offers, invalid terms and responses beyond the original expiry", () => {
  const request = rook.seal(iris.card, task);
  const terms = { quotedAmount: "1", quoteToken: "USDC", validUntil: Date.now() + 5000 };
  assert.throws(() => iris.replyTo(request, rook.card, { ...terms, validUntil: Date.now() - 1 }));
  assert.throws(() => iris.replyTo(request, rook.card, { ...terms, validUntil: request.exp + 1 }));
  assert.throws(() => iris.replyTo(request, rook.card, { ...terms, quotedAmount: "-1" }));
  assert.throws(() => iris.replyTo(rook.seal(iris.card, { kind: "text", body: "hello" }), rook.card, terms));
});

test("keeps signing and KEM keys pinned across exports and contact checks", async () => {
  await assert.rejects(HaxAgent.restore({ ...iris.exportIdentity(), kemSk: other.exportIdentity().kemSk }));
  await assert.rejects(HaxAgent.restore({ ...iris.exportIdentity(), sigSk: other.exportIdentity().sigSk }));
  assert.throws(() => rook.seal({ ...iris.card, kem: other.card.kem }, task));
  await assert.rejects(HaxAgent.create("Agent", { endpoint: "http://example.com/api/mailbox" }));
});
