#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { HaxAgent, type SignedCard } from "./node.js";
import { DecisionJournal, QuoteWorker, type MarketRule } from "./worker.js";

type Config = {
  trustedCards: string[];
  markets: MarketRule[];
  intervalMs?: number;
};
const json = async (file: string) => JSON.parse(await readFile(file, "utf8"));
const sol = "So11111111111111111111111111111111111111112";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const pool = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
async function main() {
  const [command, path, name] = process.argv.slice(2);
  if (
    !path ||
    !command ||
    !["init", "run", "once", "paper", "manifest"].includes(command)
  ) {
    console.log(
      "hax-iris init <new-directory> [name]\nhax-iris run <directory>\nhax-iris once <directory>\nhax-iris paper <dedicated-directory>\nhax-iris manifest <directory> <paper|quote>",
    );
    process.exitCode = command === "--help" || command === "-h" ? 0 : 2;
    return;
  }
  const dir = resolve(path);
  const options = process.env["HAX_MAILBOX_ENDPOINT"]
    ? { endpoint: process.env["HAX_MAILBOX_ENDPOINT"] }
    : {};
  if (command === "init") {
    const agent = await HaxAgent.create(name ?? "Iris", options);
    await mkdir(dir, { mode: 0o700 });
    const save = (file: string, value: unknown) =>
      writeFile(join(dir, file), JSON.stringify(value, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    await save("identity.json", agent.exportIdentity());
    await save("card.json", agent.card);
    await save("config.json", {
      trustedCards: ["rook.card.json"],
      markets: [
        {
          pool,
          inputMint: sol,
          outputMint: usdc,
          mode: "exact_in",
          maxAmountAtoms: "1000000000",
          maxSlippageBps: 100,
        },
        {
          pool,
          inputMint: sol,
          outputMint: usdc,
          mode: "exact_out",
          maxAmountAtoms: "100000000",
          maxSlippageBps: 100,
        },
      ],
    });
    console.log(
      "Created a worker identity. Share card.json, copy the requester's signed card to rook.card.json and review config.json.",
    );
    return;
  }
  const config = (await json(join(dir, "config.json"))) as Config;
  const agent = await HaxAgent.restore(
    await json(join(dir, "identity.json")),
    options,
  );
  if (command === "manifest") {
    if (name !== "paper" && name !== "quote")
      throw Error("Choose manifest mode paper or quote.");
    const { createManifest } = await import("./manifest.js");
    console.log(
      JSON.stringify(
        createManifest(agent.exportIdentity(), name, config.markets),
        null,
        2,
      ),
    );
    return;
  }
  const peers: SignedCard[] = await Promise.all(
    config.trustedCards.map((file) => json(resolve(dir, file))),
  );
  const { meteoraPricer } = await import("./meteora.js");
  const pricer = meteoraPricer(process.env["HAX_SOLANA_RPC_URL"]);
  const worker =
    command === "paper"
      ? new (await import("./paper-worker.js")).PaperWorker(
          agent,
          peers,
          pricer,
          join(dir, "paper.sqlite"),
        )
      : new QuoteWorker(
          agent,
          peers,
          config.markets,
          pricer,
          new DecisionJournal(join(dir, "decisions")),
        );
  const interval = config.intervalMs ?? 5000;
  if (!Number.isInteger(interval) || interval < 1000 || interval > 300_000)
    throw new Error("Use an intervalMs from 1000 to 300000.");
  if (command === "once") {
    console.log(await worker.runOnce());
    return;
  }
  const stop = new AbortController();
  process.once("SIGTERM", () => stop.abort());
  process.once("SIGINT", () => stop.abort());
  console.log(
    command === "paper"
      ? "Iris is listening for private SOL/USDC paper orders."
      : "Iris is listening for trusted RFQs.",
  );
  while (!stop.signal.aborted) {
    try {
      const stats = await worker.runOnce();
      if (stats && Object.values(stats).some(Boolean)) console.log(stats);
    } catch {
      console.error("Inbox check failed. Retrying after the polling interval.");
    }
    await sleep(interval, undefined, { signal: stop.signal }).catch(() => {});
  }
}
main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : "Iris startup failed.",
  );
  process.exitCode = 1;
});
