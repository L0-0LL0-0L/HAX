// Opt-in. Uses disposable identities, real CLI processes and read-only mainnet pool data.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HaxAgent } from "../dist/sdk/node.js";

const endpoint = process.env.HAX_TEST_MAILBOX;
if (!endpoint) throw new Error("Set HAX_TEST_MAILBOX to the intended mailbox.");
const dir = await mkdtemp(join(tmpdir(), "hax-private-quotes-"));
const cli = fileURLToPath(new URL("../dist/sdk/iris.js", import.meta.url));
const run = promisify(execFile);
const t = { pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  inputMint: "So11111111111111111111111111111111111111112", outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  mode: "exact_in", amountAtoms: "10000000", slippageBps: 50 };
const write = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
try {
  const rook = await HaxAgent.create("Rook", { endpoint });
  const peers = await Promise.all(["Iris", "Jade", "Ash"].map(n => HaxAgent.create(n, { endpoint })));
  for (const [i, peer] of peers.entries()) {
    const home = join(dir, peer.card.name);
    await mkdir(home, { mode: 0o700 });
    await write(join(home, "identity.json"), peer.exportIdentity());
    await write(join(home, "rook.card.json"), rook.card);
    const markets = ["exact_in", "exact_out"].map(mode => ({ ...t, mode, maxAmountAtoms: i === 2 ? "1" : "100000000", maxSlippageBps: 60 }));
    await write(join(home,"config.json"), { trustedCards: ["rook.card.json"], markets });
  }
  const cards = peers.map(p => p.card);
  const rounds = [rook.requestQuotes(t, cards), rook.requestQuotes({ ...t, mode: "exact_out", amountAtoms: "500000" }, cards)];
  await write(join(dir, "rounds"), rounds);
  await Promise.all(rounds.flatMap(r => r.tickets.map(ticket => rook.deliver(ticket.request))));
  await Promise.all(peers.map(p => run(process.execPath, [cli, "once", join(dir,p.card.name)], {
    env: { ...process.env, HAX_MAILBOX_ENDPOINT: endpoint }
  })));
  const restored = await HaxAgent.restore(rook.exportIdentity(), { endpoint });
  const incoming = await restored.pull();
  for (const round of JSON.parse(await readFile(join(dir,"rounds"),"utf8"))) {
    const rows = restored.compareQuotes(round,incoming);
    console.log(round.terms.mode, rows.map(r => ({ agent: r.peer.name, state: r.state,
      ...(r.state === "offered" ? { in: r.offer.estimateInAtoms, out: r.offer.estimateOutAtoms,
        bound: r.offer.minOutAtoms ?? r.offer.maxInAtoms, observedAt: new Date(r.offer.observedAt).toISOString() }
        : r.state === "declined" ? { code: r.decline.code } : {}) })));
    assert.equal(rows.filter(r => r.state === "offered").length, 2);
    assert.ok(rows.some(r => r.peer.id === peers[2].card.id && r.state === "declined" && r.decline.code === "policy"));
  }
  for (const env of incoming) await restored.ack(env);
  assert.equal((await restored.pull()).length, 0);
} finally { await rm(dir, { recursive: true, force: true }); }
