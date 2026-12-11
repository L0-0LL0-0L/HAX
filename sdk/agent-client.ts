import { DatabaseSync } from "node:sqlite";
import { HaxAgent, type Envelope } from "./node.js";
import { verifyManifest, type Manifest } from "./manifest.js";
import {
  paperOrder,
  units,
  PAPER_POOL,
  WSOL,
  USDC,
  type PaperOrder,
} from "../src/lib/paper-order.js";
import { checkedTerms, sameTerms, type RfqTerms } from "../src/lib/rfq.js";

export class AgentClient {
  private db: DatabaseSync;
  constructor(
    private agent: HaxAgent,
    private workers: Manifest[],
    file: string,
  ) {
    workers.forEach((m) => verifyManifest(m));
    if (new Set(workers.map((m) => m.card.id)).size !== workers.length)
      throw Error("Configure one manifest per worker identity.");
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs(token TEXT PRIMARY KEY, specification TEXT NOT NULL, envelope TEXT NOT NULL, kind TEXT NOT NULL, worker TEXT NOT NULL); CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, envelope TEXT NOT NULL, payload TEXT)",
    );
  }
  listWorkers() {
    return this.workers.map((m) => ({
      id: m.card.id,
      name: m.card.name,
      capability: m.capability,
      markets: m.markets,
      expiresAt: m.expiresAt,
      expired: m.expiresAt <= Date.now(),
      availability: "unprobed",
    }));
  }
  private worker(id: string, capability: Manifest["capability"]) {
    const m = this.workers.find(
      (m) => m.card.id === id && m.capability === capability,
    );
    if (!m)
      throw Error("Choose a configured worker with the required capability.");
    return verifyManifest(m);
  }
  private async submit(
    token: string,
    worker: Manifest,
    kind: string,
    payload: Parameters<HaxAgent["seal"]>[1],
    ttl: number,
  ) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(token))
      throw Error(
        "Provide a stable idempotency token (1–80 letters, digits, _ or -).",
      );
    const specification = JSON.stringify([worker.card.id, kind, payload]);
    let row = this.db.prepare("SELECT * FROM jobs WHERE token=?").get(token);
    if (!row) {
      const envelope = this.agent.seal(worker.card, payload, ttl);
      this.db
        .prepare("INSERT OR IGNORE INTO jobs VALUES(?,?,?,?,?)")
        .run(
          token,
          specification,
          JSON.stringify(envelope),
          kind,
          worker.card.id,
        );
      row = this.db.prepare("SELECT * FROM jobs WHERE token=?").get(token)!;
    }
    if (row["specification"] !== specification)
      throw Error("Idempotency token is already bound to different terms.");
    const envelope: Envelope = JSON.parse(String(row["envelope"]));
    await this.agent.deliver(envelope);
    return {
      jobId: token,
      requestId: envelope.id,
      state: "queued",
      expiresAt: envelope.exp,
    };
  }
  async startPaper(token: string, id: string, order: PaperOrder) {
    const m = this.worker(id, "paper"),
      o = paperOrder(order);
    if (
      !m.markets.some(
        (r) =>
          r.pool === PAPER_POOL &&
          r.inputMint === WSOL &&
          r.outputMint === USDC &&
          r.mode === "exact_in" &&
          BigInt(r.maxAmountAtoms) >= units(o.sol, 9) &&
          r.maxSlippageBps >= 50,
      )
    )
      throw Error("Order exceeds the advertised worker limits.");
    return this.submit(
      token,
      m,
      "paper",
      { kind: "text", body: JSON.stringify(o) },
      o.minutes * 60,
    );
  }
  async requestQuote(token: string, id: string, raw: RfqTerms) {
    const m = this.worker(id, "quote"),
      terms = checkedTerms(raw);
    if (
      !m.markets.some(
        (r) =>
          r.pool === terms.pool &&
          r.inputMint === terms.inputMint &&
          r.outputMint === terms.outputMint &&
          r.mode === terms.mode &&
          BigInt(r.maxAmountAtoms) >= BigInt(terms.amountAtoms) &&
          r.maxSlippageBps >= terms.slippageBps,
      )
    )
      throw Error("Quote exceeds the advertised worker limits.");
    return this.submit(token, m, "quote", { kind: "rfq", terms }, 300);
  }
  private async collect() {
    for (const env of await this.agent.pull()) {
      // Store every envelope before ACK so unrelated mail is never silently lost.
      let payload = null;
      const worker = this.workers.find((m) => m.card.id === env.from);
      if (worker) {
        try {
          payload = JSON.stringify(this.agent.open(env, worker.card));
        } catch {
          /* Preserve rejected ciphertext for inspection. */
        }
      }
      this.db
        .prepare("INSERT OR IGNORE INTO inbox VALUES(?,?,?)")
        .run(env.from + "/" + env.id, JSON.stringify(env), payload);
      await this.agent.ack(env);
    }
  }
  async status(token: string, query = true) {
    const row = this.db.prepare("SELECT * FROM jobs WHERE token=?").get(token);
    if (!row) throw Error("Unknown local job.");
    const request: Envelope = JSON.parse(String(row["envelope"]));
    const m = this.workers.find((m) => m.card.id === row["worker"])!;
    if (query && row["kind"] === "paper") {
      const bucket = Math.floor(Date.now() / 30000);
      await this.submit(
        "status_" + request.id + "_" + bucket,
        m,
        "status",
        {
          kind: "text",
          body: JSON.stringify({
            kind: "paper_status_request_v1",
            requestId: request.id,
          }),
        },
        300,
      );
    }
    await this.collect();
    const replies: Array<{ at: number; payload: unknown }> = [];
    for (const r of this.db
      .prepare("SELECT envelope,payload FROM inbox")
      .all()) {
      const env: Envelope = JSON.parse(String(r["envelope"]));
      if (env.from !== m.card.id) continue;
      try {
        const p = JSON.parse(String(r["payload"])) as Parameters<
          HaxAgent["seal"]
        >[1];
        if (!p) continue;
        if (
          (p.kind === "rfq_offer" || p.kind === "rfq_decline") &&
          p.requestId === request.id
        ) {
          const original = JSON.parse(String(row["specification"]))[2];
          if (
            p.kind === "rfq_decline" ||
            (sameTerms(p.terms, original.terms) && p.validUntil <= request.exp)
          )
            replies.push({ at: env.ts, payload: p });
        }
        if (p.kind === "text") {
          if (p.body.startsWith("Iris paper scorecard · " + request.id + "\n"))
            replies.push({
              at: env.ts,
              payload: { state: "completed", scorecard: p.body },
            });
          else {
            const s = JSON.parse(p.body);
            if (
              s.kind === "paper_status_v1" &&
              s.requestId === request.id &&
              ["unknown", "accepted", "running", "completed"].includes(
                s.state,
              ) &&
              Number.isSafeInteger(s.observedAt) &&
              s.observedAt <= env.ts + 2000 &&
              this.db
                .prepare(
                  "SELECT envelope FROM jobs WHERE kind='status' AND worker=?",
                )
                .all(m.card.id)
                .some((q) => JSON.parse(String(q["envelope"])).id === s.queryId)
            )
              replies.push({ at: env.ts, payload: s });
          }
        }
      } catch {
        /* Unrelated, malformed or expired replies do not describe this job. */
      }
    }
    replies.sort((a, b) => b.at - a.at);
    const now = Date.now();
    const annotated = replies.map((r) => {
      const p = r.payload as { kind?: string; validUntil?: number };
      return {
        ...r,
        ...(p.kind === "rfq_offer"
          ? { expired: !p.validUntil || p.validUntil <= now }
          : {}),
      };
    });
    const latest = replies[0]?.payload as
      { kind?: string; state?: string; validUntil?: number } | undefined;
    let state = now > request.exp ? "awaiting_result" : "queued";
    if (latest?.kind === "rfq_offer")
      state = latest.validUntil! > now ? "offered" : "quote_expired";
    else if (latest?.kind === "rfq_decline") state = "declined";
    else if (latest?.state) state = latest.state;
    return {
      jobId: token,
      requestId: request.id,
      kind: row["kind"],
      state,
      replies: annotated,
      note: "Queued means mailbox acceptance. Worker state is reported only by a verified reply.",
    };
  }
}
