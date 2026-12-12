#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { HaxAgent } from "./node.js";
import { ServiceProviders } from "./services.js";
const json = async (path: string) => JSON.parse(await readFile(path, "utf8"));
async function main() {
  const [command, path, arg, extra] = process.argv.slice(2);
  if (!path)
    throw Error(
      "Usage: hax-services import|approve|revoke|select|list|probe|collect|rank|request|status|retry <requester-directory> [public arguments]",
    );
  const dir = resolve(path);
  const agent = await HaxAgent.restore(
    await json(join(dir, "identity.json")),
    process.env["HAX_MAILBOX_URL"] ? { endpoint: process.env["HAX_MAILBOX_URL"] } : {},
  );
  const providers = new ServiceProviders(agent, join(dir, "private-work.sqlite"));
  try {
    let value: unknown;
    switch (command) {
      case "import":
        value = providers.import(await json(resolve(arg ?? "")));
        break;
      case "approve":
        value = providers.approve(arg ?? "");
        break;
      case "revoke":
        value = providers.approve(arg ?? "", false);
        break;
      case "select":
        value = providers.select(arg ?? "");
        break;
      case "list":
        value = providers.list();
        break;
      case "probe":
        value = await providers.probe(arg ?? "", extra);
        break;
      case "collect":
        value = await providers.collectHealth();
        break;
      case "rank": {
        if (!["lowest_fee", "fastest", "reliable"].includes(extra ?? ""))
          throw Error("Choose lowest_fee, fastest or reliable.");
        value = providers.rank(
          await json(resolve(arg ?? "")),
          extra as "lowest_fee" | "fastest" | "reliable",
        );
        break;
      }
      case "request": {
        const input = await json(resolve(extra ?? ""));
        value = await providers.request(arg ?? "", input.manifestHash, input.terms, input.payer);
        break;
      }
      case "status":
        value = await providers.status(arg ?? "");
        break;
      case "retry":
        value = await providers.retry(arg ?? "");
        break;
      default:
        throw Error("Unknown provider command.");
    }
    console.log(JSON.stringify(value));
  } finally {
    providers.db.close();
  }
}
main().catch(() => {
  console.error(
    "Provider command failed. Check exact approvals, original job and private local configuration. No wallet actions exist.",
  );
  process.exitCode = 1;
});

