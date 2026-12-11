#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HaxAgent } from "./node.js";
import { AgentClient } from "./agent-client.js";
import { serviceTermsSchema } from "../src/lib/service-wire.js";
import type { Manifest } from "./manifest.js";

const json = async (file: string) => JSON.parse(await readFile(file, "utf8"));
async function main() {
  const path = process.argv[2];
  if (!path) throw Error("Usage: hax-mcp <requester-directory>");
  const dir = resolve(path);
  const config = (await json(join(dir, "mcp.json"))) as {
    manifests: string[];
    serviceManifest?: string;
    endpoint?: string;
  };
  if (!Array.isArray(config.manifests) || (!config.manifests.length&&!config.serviceManifest))
    throw Error("Configure at least one signed worker manifest in mcp.json.");
  const agent = await HaxAgent.restore(
    await json(join(dir, "identity.json")),
    config.endpoint ? { endpoint: config.endpoint } : {},
  );
  const manifests: Manifest[] = await Promise.all(
    config.manifests.map((p) => json(resolve(dir, p))),
  );
  const service = config.serviceManifest ? new (await import("./service-client.js")).ServiceClient(agent,await json(resolve(dir,config.serviceManifest)),join(dir,"private-work.sqlite")) : null;
  if(service && manifests.some(m=>m.card.id===service.approved.card.id))throw Error("Use a dedicated service provider identity distinct from quote/paper workers.");
  const client = new AgentClient(agent, manifests, join(dir, "jobs.sqlite"),env=>env.from!==service?.approved.card.id);
  const server = new McpServer({ name: "hax", version: "0.7.0" });
  // Serialize calls that share the identity's durable inbox and outbox.
  let pending: Promise<unknown> = Promise.resolve();
  const call = (fn: () => unknown | Promise<unknown>) => {
    const result = pending.then(fn);
    pending = result.catch(() => {});
    return result.then(
      (value) => ({
        content: [{ type: "text" as const, text: JSON.stringify(value) }],
      }),
      (error) => ({
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              error instanceof Error ? error.message : "HAX operation failed.",
          },
        ],
      }),
    );
  };
  const jobId = z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,80}$/)
    .describe(
      "Stable caller-chosen idempotency token. Reuse for delivery retries.",
    );
  const worker = z.string().describe("Worker fingerprint from list_workers.");
  server.registerTool(
    "list_workers",
    {
      description:
        "List locally approved signed worker capabilities and limits. Health observations are local and never guarantee online.",
      inputSchema: {},
    },
    () => call(() => client.listWorkers()),
  );
  server.registerTool(
    "request_private_quote",
    {
      description:
        "Send an encrypted Meteora RFQ to an approved worker. Returns a job ID; poll get_order_status for the signed quote.",
      inputSchema: {
        jobId,
        worker,
        pool: z.string(),
        inputMint: z.string(),
        outputMint: z.string(),
        mode: z.enum(["exact_in", "exact_out"]),
        amountAtoms: z.string(),
        slippageBps: z.number().int().min(0).max(10000),
      },
    },
    ({ jobId, worker, ...terms }) =>
      call(() => client.requestQuote(jobId, worker, terms)),
  );
  server.registerTool(
    "start_paper_order",
    {
      description:
        "Send a private SOL/USDC simulation mandate to an approved Iris paper worker. Uses live quotes and hypothetical fills.",
      inputSchema: {
        jobId,
        worker,
        sol: z.string(),
        floor: z.string().describe("Minimum USDC per SOL"),
        minutes: z.number().int().min(1).max(60),
      },
    },
    ({ jobId, worker, ...terms }) =>
      call(() =>
        client.startPaper(jobId, worker, { kind: "paper_sell_v1", ...terms }),
      ),
  );
  server.registerTool(
    "get_order_status",
    {
      description:
        "Collect verified job replies. For paper jobs also request a fresh worker status. Poll again after the worker's next cycle.",
      inputSchema: { jobId },
    },
    ({ jobId }) => call(() => client.status(jobId)),
  );
  server.registerTool(
    "get_scorecard",
    {
      description:
        "Collect the signed scorecard after a paper order expires. Returns available verified replies with their observation timestamps.",
      inputSchema: { jobId },
    },
    ({ jobId }) => call(() => client.status(jobId, false)),
  );
  server.registerTool("probe_workers",{description:"Send authenticated encrypted health probes to locally approved workers. Poll each returned job ID; a queued receipt is not availability.",inputSchema:{jobId,workers:z.array(z.string()).min(1).max(100)}},({jobId,workers})=>call(()=>client.probeWorkers(jobId,workers)));
  server.registerTool("route_private_quote",{description:"Route an indicative private quote among up to three approved compatible workers. Poll get_order_status to advance fallback. Terms reach each contacted worker; no fees or wallet actions.",inputSchema:{jobId,workers:z.array(z.string()).min(1).max(3),routing:z.enum(["fastest","reliable"]).default("fastest"),timeoutMs:z.number().int().min(1000).max(60000).default(15000),cancel:z.boolean().default(false),pool:z.string(),inputMint:z.string(),outputMint:z.string(),mode:z.enum(["exact_in","exact_out"]),amountAtoms:z.string(),slippageBps:z.number().int().min(0).max(10000)}},({jobId,workers,routing,timeoutMs,cancel,...terms})=>call(()=>cancel?client.cancelRoute(jobId):client.routeQuote(jobId,terms,workers,routing,timeoutMs)));
  server.registerTool("request_private_work",{description:"Request an encrypted fixed-price report invoice from the single explicitly configured provider. Never signs or pays. Job ID is 32 lowercase hex characters.",inputSchema:{jobId:z.string().regex(/^[a-f0-9]{32}$/),terms:serviceTermsSchema,payer:z.string()}},({jobId,terms,payer})=>call(()=>{if(!service)throw Error("No approved service provider configured.");return service.request(jobId,terms,payer);}));
  for(const name of ["get_private_work_status","get_private_work_result"])server.registerTool(name,{description:"Collect bound encrypted private work invoice/result; no wallet, payment signing or swap operations.",inputSchema:{jobId:z.string().regex(/^[a-f0-9]{32}$/)}},({jobId})=>call(()=>{if(!service)throw Error("No approved service provider configured.");return service.status(jobId);}));
  await server.connect(new StdioServerTransport());
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : "HAX MCP startup failed.");
  process.exitCode = 1;
});
