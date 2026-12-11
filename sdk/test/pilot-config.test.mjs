import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { HaxAgent } from "../dist/sdk/node.js";
import { publishService, SERVICE_USDC } from "../dist/sdk/service.js";

const configUrl = new URL("../pilot.config.json", import.meta.url);
const approved = {
  kind: "hax_service_pilot_v1",
  network: "solana-mainnet",
  mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  decimals: 6,
  payout: "6rnU3veq5NKnKeQuVobhNv25F1i3TzY5oqA1BWnE1mAL",
  feeAtoms: "100000",
};

test("public pilot config is exactly the owner-approved terms", async () => {
  const config = JSON.parse(await readFile(configUrl, "utf8"));
  assert.deepEqual(config, approved);
  const provider = await HaxAgent.create("Disposable pilot publisher");
  const manifest = publishService(provider, config.payout, config.feeAtoms, Date.now());
  assert.equal(manifest.feeAtoms, "100000");
  assert.equal(manifest.payout, approved.payout);
  assert.equal(manifest.network, "solana-mainnet");
  assert.equal(manifest.mint, SERVICE_USDC);
  assert.equal(manifest.decimals, 6);
});

test("custom providers keep their own explicitly supplied fee and payout", async () => {
  const provider = await HaxAgent.create("Disposable custom publisher");
  const payout = Keypair.generate().publicKey.toBase58();
  const manifest = publishService(provider, payout, "250000", Date.now());
  assert.equal(manifest.feeAtoms, "250000");
  assert.equal(manifest.payout, payout);
});

test("CLI publishes bundled pilot terms without retyping price or wallet", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hax-pilot-cli-"));
  const cli = new URL("../dist/sdk/service-cli.js", import.meta.url).pathname;
  execFileSync(process.execPath, [cli, "init", dir], { stdio: "pipe" });
  execFileSync(process.execPath, [cli, "publish", dir], { stdio: "pipe" });
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.feeAtoms, approved.feeAtoms);
  assert.equal(manifest.payout, approved.payout);
  assert.equal(manifest.mint, approved.mint);
  assert.equal(manifest.network, approved.network);
  assert.equal(manifest.decimals, approved.decimals);
});
