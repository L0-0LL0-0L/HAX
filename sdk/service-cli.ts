#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { Connection } from "@solana/web3.js";
import { HaxAgent } from "./node.js";
import { publishService, verifyProvider } from "./service.js";
import { ServiceWorker, finalizedPayment } from "./service-worker.js";
import { meteoraPricer } from "./meteora.js";
import { verifyCard } from "../src/lib/hax-crypto.js";
import { MAINNET_GENESIS } from "../src/lib/mainnet-trade.js";
const json = async (p: string) => JSON.parse(await readFile(p, "utf8"));
async function main() {
  const [command, path, ...args] = process.argv.slice(2);
  if (!path)
    throw Error(
      "Usage: hax-service init|publish|trust|once|run <private-directory> [public arguments]",
    );
  const dir = resolve(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (command === "init") {
    const a = await HaxAgent.create("HAX report provider");
    await writeFile(
      join(dir, "identity.json"),
      JSON.stringify(a.exportIdentity()),
      { flag: "wx", mode: 0o600 },
    );
    await writeFile(join(dir, "card.json"), JSON.stringify(a.card), {
      flag: "wx",
      mode: 0o600,
    });
    console.log(
      "Dedicated identity initialized. No payout or price configured.",
    );
    return;
  }
  if (command === "trust") {
    const c = verifyCard(await json(resolve(args[0] ?? "")));
    await writeFile(join(dir, "customer.json"), JSON.stringify(c), {
      mode: 0o600,
    });
    console.log("Single public customer card pinned.");
    return;
  }
  const agent = await HaxAgent.restore(
    await json(join(dir, "identity.json")),
    process.env["HAX_MAILBOX_URL"]
      ? { endpoint: process.env["HAX_MAILBOX_URL"] }
      : {},
  );
  if (command === "publish") {
    if (!args[0] || !args[1])
      throw Error(
        "Supply your public payout wallet and integer USDC fee atoms.",
      );
    const m = publishService(agent, args[0], args[1]);
    await writeFile(join(dir, "manifest.json"), JSON.stringify(m), {
      mode: 0o600,
    });
    console.log(
      "Signed manifest saved; customer must explicitly approve full hash, fee and payout.",
    );
    return;
  }
  if (!["once", "run"].includes(command ?? ""))
    throw Error("Unknown service command.");
  const rpc = process.env["HAX_SOLANA_RPC_URL"];
  if (!rpc || new URL(rpc).protocol !== "https:")
    throw Error(
      "Configure server-only HAX_SOLANA_RPC_URL in the operator environment.",
    );
  const c = new Connection(rpc, {
    commitment: "confirmed",
    disableRetryOnRateLimit: true,
  });
  if ((await c.getGenesisHash()) !== MAINNET_GENESIS)
    throw Error("RPC is not mainnet.");
  const worker = new ServiceWorker(
    agent,
    await json(join(dir, "manifest.json")),
    verifyCard(await json(join(dir, "customer.json"))),
    meteoraPricer(rpc),
    (s) => finalizedPayment(rpc, s),
    join(dir, "service.sqlite"),
  );
  do {
    await worker.runOnce();
    if (command === "once") break;
    await new Promise((r) => setTimeout(r, 5000));
  } while (true);
}
main().catch(() => {
  console.error(
    "Service command failed. Check private configuration, mainnet RPC, signed manifest and customer card. No wallet operations exist.",
  );
  process.exitCode = 1;
});
