import { isHealthRequest, healthResponse } from "./health.js";
import { statusReply } from "./job-status.js";
import { DatabaseSync } from "node:sqlite";
import {
  verifyCard,
  type Envelope,
  type SignedCard,
} from "../src/lib/hax-crypto.js";
import { paperOrder } from "../src/lib/paper-order.js";
import type { HaxAgent } from "./node.js";
import { paperTick, scorecard, startPaper } from "./paper.js";
import type { Pricer } from "./worker.js";

export class PaperWorker {
  private peers: Map<string, SignedCard>;
  private db: DatabaseSync;
  constructor(
    private agent: HaxAgent,
    cards: SignedCard[],
    private price: Pricer,
    file: string,
  ) {
    this.peers = new Map(
      cards.map((raw) => {
        const c = verifyCard(raw);
        return [c.id, c];
      }),
    );
    this.db = new DatabaseSync(file);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS status_replies(id TEXT PRIMARY KEY,response TEXT NOT NULL,expiry INTEGER NOT NULL)",
    );
    this.db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, sender TEXT NOT NULL, state TEXT NOT NULL, report TEXT, delivered INTEGER DEFAULT 0)",
    );
  }
  async runOnce() {
    this.db
      .prepare("DELETE FROM status_replies WHERE expiry < ?")
      .run(Date.now());
    for (const env of await this.agent.pull()) {
      const peer = this.peers.get(env.from);
      if (peer) {
        let order;
        let msg;
        try {
          msg = this.agent.open(env, peer);
        } catch {
          await this.agent.ack(env);
          continue;
        }
        if (msg.kind === "text" && isHealthRequest(msg.body)) {
          const key="health/"+env.from+"/"+env.id;
          const saved=this.db.prepare("SELECT response FROM status_replies WHERE id=?").get(key);
          let response=saved?JSON.parse(String(saved["response"])):healthResponse(this.agent,peer,env,"paper");
          if(response){this.db.prepare("INSERT OR IGNORE INTO status_replies VALUES(?,?,?)").run(key,JSON.stringify(response),response.exp);response=JSON.parse(String(this.db.prepare("SELECT response FROM status_replies WHERE id=?").get(key)!["response"]));await this.agent.deliver(response);}
          await this.agent.ack(env);continue;
        }
        if (msg.kind === "text") {
          const reply = statusReply(this.db, this.agent, peer, env, msg.body);
          if (reply) {
            await this.agent.deliver(reply);
            await this.agent.ack(env);
            continue;
          }
        }
        try {
          if (msg.kind === "text") order = paperOrder(JSON.parse(msg.body));
        } catch {
          /* Ignore unsupported messages on this dedicated identity. */
        }
        if (order) {
          const state = startPaper(order, env.ts);
          this.db
            .prepare(
              "INSERT OR IGNORE INTO orders(id,sender,state) VALUES(?,?,?)",
            )
            .run(env.from + "/" + env.id, env.from, JSON.stringify(state));
        }
      }
      await this.agent.ack(env);
    }
    for (const row of this.db
      .prepare("SELECT * FROM orders WHERE delivered=0")
      .all()) {
      const id = String(row["id"]),
        before = String(row["state"]);
      const peer = this.peers.get(String(row["sender"]));
      if (!peer) continue;
      const state: ReturnType<typeof startPaper> = JSON.parse(before);
      if (Date.now() < state.end) {
        await paperTick(state, this.price);
        const next = JSON.stringify(state);
        if (next !== before)
          this.db
            .prepare(
              "UPDATE orders SET state=? WHERE id=? AND state=? AND report IS NULL",
            )
            .run(next, id, before);
        continue;
      }
      let report: Envelope;
      if (row["report"]) {
        report = JSON.parse(String(row["report"]));
        if (report.exp <= Date.now()) {
          this.db
            .prepare("UPDATE orders SET report=NULL WHERE id=? AND report=?")
            .run(id, String(row["report"]));
          continue;
        }
      } else {
        report = this.agent.seal(
          peer,
          { kind: "text", body: scorecard(state, id.split("/")[1]!) },
          86400,
        );
        if (
          !this.db
            .prepare(
              "UPDATE orders SET report=? WHERE id=? AND state=? AND report IS NULL",
            )
            .run(JSON.stringify(report), id, before).changes
        )
          continue;
      }
      try {
        await this.agent.deliver(report);
      } catch {
        continue;
      } // Retry this same sealed report on the next poll.
      this.db
        .prepare("UPDATE orders SET delivered=1 WHERE id=? AND report=?")
        .run(id, JSON.stringify(report));
    }
  }
}
