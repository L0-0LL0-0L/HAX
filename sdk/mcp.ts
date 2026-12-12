#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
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
    serviceManifests?: string[];
    serviceApprovals?: string[];
    endpoint?: string;
  };
  const historicalServices = existsSync(join(dir, "private-work.sqlite"));
  if (
    !Array.isArray(config.manifests) ||
    (!config.manifests.length &&
      !config.serviceManifest &&
      !config.serviceManifests?.length &&
      !historicalServices)
  )
    throw Error("Configure at least one signed worker manifest in mcp.json.");
  const agent = await HaxAgent.restore(
    await json(join(dir, "identity.json")),
    config.endpoint ? { endpoint: config.endpoint } : {},
  );
  const manifests: Manifest[] = await Promise.all(
    config.manifests.map((p) => json(resolve(dir, p))),
  );
  // Lazy private-work dependencies. Explicit configured hashes approve new multi-provider imports.
  const service =
    config.serviceManifest || config.serviceManifests?.length || historicalServices
      ? new (await import("./services.js")).ServiceProviders(
          agent,
          join(dir, "private-work.sqlite"),
        )
      : null;
  if (service) {
    const { serviceHash } = await import("../src/lib/service-wire.js");
    const { verifyProvider } = await import("./service.js");
    const loadManifest = (raw: unknown) => {
      // Validate signature/schema before considering expiry. Historical restoration is job-bound,
      // not a relaxed import, and never grants approval or selection.
      const signed = raw as import("../src/lib/service-wire.js").ServiceManifest;
      const m = verifyProvider(raw, Math.min(Date.now(), signed.expiresAt - 1));
      const hash = serviceHash(m);
      if (m.expiresAt <= Date.now()) {
        if (service.historicalJobIds(hash).length) service.restoreHistorical(m);
      } else if (!service.registry().entries.some((e) => serviceHash(e.manifest) === hash)) {
        service.import(m);
      }
      return m;
    };
    for (const path of config.serviceManifests ?? []) {
      loadManifest(await json(resolve(dir, path)));
    }
    for (const hash of config.serviceApprovals ?? []) {
      const entry = service.registry().entries.find((e) => serviceHash(e.manifest) === hash);
      if (!entry || entry.manifest.expiresAt <= Date.now()) continue;
      if (!entry?.approved) service.approve(hash);
    }
    // Legacy single-provider configuration is an explicit operator approval, preserving old jobs.
    if (config.serviceManifest) {
      const m = await json(resolve(dir, config.serviceManifest));
      const known = service
        .registry()
        .entries.some((e) => serviceHash(e.manifest) === serviceHash(m));
      loadManifest(m);
      if (m.expiresAt > Date.now()) {
        if (!known) service.approve(serviceHash(m));
        if (!service.registry().selected && !known) service.select(serviceHash(m));
      }
    }
    if (manifests.some((m) => service.reservedProviderIds().has(m.card.id)))
      throw Error(
        "Use service provider identities distinct from quote/paper workers, including historical jobs.",
      );
  }
  const client = new AgentClient(
    agent,
    manifests,
    join(dir, "jobs.sqlite"),
    (env) => !service?.reservedProviderIds().has(env.from),
  );
  const server = new McpServer({ name: "hax", version: "0.8.0" });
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
            text: error instanceof Error ? error.message : "HAX operation failed.",
          },
        ],
      }),
    );
  };
  const jobId = z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,80}$/)
    .describe("Stable caller-chosen idempotency token. Reuse for delivery retries.");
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
    ({ jobId, worker, ...terms }) => call(() => client.requestQuote(jobId, worker, terms)),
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
      call(() => client.startPaper(jobId, worker, { kind: "paper_sell_v1", ...terms })),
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
  server.registerTool(
    "probe_workers",
    {
      description:
        "Send authenticated encrypted health probes to locally approved workers. Poll each returned job ID; a queued receipt is not availability.",
      inputSchema: { jobId, workers: z.array(z.string()).min(1).max(100) },
    },
    ({ jobId, workers }) => call(() => client.probeWorkers(jobId, workers)),
  );
  server.registerTool(
    "route_private_quote",
    {
      description:
        "Route an indicative private quote among up to three approved compatible workers. Poll get_order_status to advance fallback. Terms reach each contacted worker; no fees or wallet actions.",
      inputSchema: {
        jobId,
        workers: z.array(z.string()).min(1).max(3),
        routing: z.enum(["fastest", "reliable"]).default("fastest"),
        timeoutMs: z.number().int().min(1000).max(60000).default(15000),
        cancel: z.boolean().default(false),
        pool: z.string(),
        inputMint: z.string(),
        outputMint: z.string(),
        mode: z.enum(["exact_in", "exact_out"]),
        amountAtoms: z.string(),
        slippageBps: z.number().int().min(0).max(10000),
      },
    },
    ({ jobId, workers, routing, timeoutMs, cancel, ...terms }) =>
      call(() =>
        cancel
          ? client.cancelRoute(jobId)
          : client.routeQuote(jobId, terms, workers, routing, timeoutMs),
      ),
  );
  server.registerTool(
    "request_private_work",
    {
      description:
        "Request an encrypted fixed-price report invoice from the explicitly selected approved provider. Never signs or pays. Job ID is 32 lowercase hex characters.",
      inputSchema: {
        jobId: z.string().regex(/^[a-f0-9]{32}$/),
        manifestHash: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        terms: serviceTermsSchema,
        payer: z.string(),
      },
    },
    ({ jobId, manifestHash, terms, payer }) =>
      call(() => {
        if (!service) throw Error("No approved service provider configured.");
        const hash = manifestHash ?? service.registry().selected;
        if (!hash) throw Error("Explicitly select provider first.");
        return service.request(jobId, hash, terms, payer);
      }),
  );
  for (const name of ["get_private_work_status", "get_private_work_result"])
    server.registerTool(
      name,
      {
        description:
          "Collect bound encrypted private work invoice/result; no wallet, payment signing or swap operations.",
        inputSchema: { jobId: z.string().regex(/^[a-f0-9]{32}$/) },
      },
      ({ jobId }) =>
        call(() => {
          if (!service) throw Error("No approved service provider configured.");
          return service.status(jobId);
        }),
    );
  server.registerTool(
    "list_private_work_providers",
    {
      description:
        "List persistent approved manifests, selection and local health/history. No discovery, wallet or payment.",
      inputSchema: {},
    },
    () =>
      call(() => {
        if (!service) throw Error("Configure private work first.");
        return service.list();
      }),
  );
  server.registerTool(
    "select_private_work_provider",
    {
      description:
        "Explicit unpaid selection of an approved full manifest hash. Sends no trade terms or payment.",
      inputSchema: { manifestHash: z.string().regex(/^[a-f0-9]{64}$/) },
    },
    ({ manifestHash }) =>
      call(() => {
        if (!service) throw Error("Configure private work first.");
        return service.select(manifestHash);
      }),
  );
  server.registerTool(
    "probe_private_work_provider",
    {
      description:
        "Send or retry the same encrypted health probe. No trade terms/billing. Queued is not health.",
      inputSchema: {
        manifestHash: z.string().regex(/^[a-f0-9]{64}$/),
        probeId: z
          .string()
          .regex(/^[a-f0-9]{32}$/)
          .optional(),
      },
    },
    ({ manifestHash, probeId }) =>
      call(() => {
        if (!service) throw Error("Configure private work first.");
        return service.probe(manifestHash, probeId);
      }),
  );
  server.registerTool(
    "collect_private_work_health",
    {
      description:
        "Explicitly collect correlated authenticated health replies; no polling runs in the background.",
      inputSchema: {},
    },
    () =>
      call(() => {
        if (!service) throw Error("Configure private work first.");
        return service.collectHealth();
      }),
  );
  server.registerTool(
    "rank_private_work_providers",
    {
      description:
        "Compare compatible fresh approved providers by exact fee or local response/completion samples. No automatic selection or purchase.",
      inputSchema: {
        terms: serviceTermsSchema,
        preference: z.enum(["lowest_fee", "fastest", "reliable"]),
      },
    },
    ({ terms, preference }) =>
      call(() => {
        if (!service) throw Error("Configure private work first.");
        return service.rank(terms, preference);
      }),
  );
  server.registerTool(
    "retry_private_work",
    {
      description:
        "Retry original provider/job only, preserving invoice and signed payment evidence. Never repurchase or fail over.",
      inputSchema: { jobId: z.string().regex(/^[a-f0-9]{32}$/) },
    },
    ({ jobId }) =>
      call(() => {
        if (!service) throw Error("Configure private work first.");
        return service.retry(jobId);
      }),
  );
  await server.connect(new StdioServerTransport());
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : "HAX MCP startup failed.");
  process.exitCode = 1;
});

