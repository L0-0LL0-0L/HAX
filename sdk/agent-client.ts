import { workerHealthRequest, parseWorkerHealth } from "../src/lib/worker-wire.js";
import { temporalError, verifyEnvelope } from "../src/lib/hax-crypto.js";
import type { QuoteRound } from "../src/lib/rfq-round.js";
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
    private ownsEnvelope: (envelope: Envelope) => boolean = () => true,
  ) {
    workers.forEach((m) => verifyManifest(m, Math.min(Date.now(),m.expiresAt-1)));
    if (new Set(workers.map((m) => m.card.id)).size !== workers.length)
      throw Error("Configure one manifest per worker identity.");
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs(token TEXT PRIMARY KEY, specification TEXT NOT NULL, envelope TEXT NOT NULL, kind TEXT NOT NULL, worker TEXT NOT NULL); CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY, envelope TEXT NOT NULL, payload TEXT)",
    );
    this.db.exec("CREATE TABLE IF NOT EXISTS routes(token TEXT PRIMARY KEY,specification TEXT NOT NULL,state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS observations(requester TEXT,worker TEXT,request TEXT,outcome TEXT,latency INTEGER,observed INTEGER,PRIMARY KEY(requester,worker,request))");
    // Existing databases keep their ciphertexts; legacy receipts have unknown local RTT.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [table,column] of [["inbox","receivedAt"],["jobs","dispatchedAt"]]) {
        if(!this.db.prepare(`PRAGMA table_info(${table})`).all().some(r=>r["name"]===column)) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`);
          if(table==="inbox")this.db.exec("UPDATE observations SET latency=NULL");
        }
      }
      this.db.exec("COMMIT");
    } catch(e){this.db.exec("ROLLBACK");throw e;}

  }
  listWorkers() {
    return this.workers.map((m) => {
      const observations=this.db.prepare("SELECT * FROM observations WHERE requester=? AND worker=?").all(this.agent.card.id,m.card.id);
      const health=this.db.prepare("SELECT envelope FROM jobs WHERE kind='health' AND worker=? ORDER BY rowid DESC LIMIT 1").get(m.card.id);
      const q=health?JSON.parse(String(health["envelope"])) as Envelope:null;
      const observation=q?observations.find(o=>o["request"]===q.id):null;
      const availability=q&&q.from===this.agent.card.id?observation?.["outcome"]==="reply"&&Date.now()-Number(observation["observed"])<60000?"responsive recently (not guaranteed online)":q.exp<=Date.now()?"timed out":"checking":"unknown / unprobed";
      return ({
      id: m.card.id,
      name: m.card.name,
      capability: m.capability,
      markets: m.markets,
      expiresAt: m.expiresAt,
      expired: m.expiresAt <= Date.now(),
      availability,
      localHistory:{recentLatencyMs:(()=>{const samples=observations.filter(o=>o["outcome"]==="reply"&&o["latency"]!==null).slice(-10);return samples.length?samples.reduce((n,o)=>n+Number(o["latency"]),0)/samples.length:null;})(),attempts:observations.length,validReplies:observations.filter(o=>o["outcome"]==="reply").length,declines:observations.filter(o=>o["outcome"]==="decline").length,timeouts:observations.filter(o=>o["outcome"]==="timeout").length,lastObservation:Math.max(0,...observations.map(o=>Number(o["observed"])||0))},
    });});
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
    if(this.db.prepare("SELECT token FROM routes WHERE token=?").get(token))throw Error("Job ID already bound to a route.");
    const specification = JSON.stringify([worker.card.id, kind, payload, this.agent.card.id]);
    let row = this.db.prepare("SELECT * FROM jobs WHERE token=?").get(token);
    if (!row) {
      const envelope = this.agent.seal(worker.card, payload, ttl);
      this.db
        .prepare("INSERT OR IGNORE INTO jobs(token,specification,envelope,kind,worker,dispatchedAt) VALUES(?,?,?,?,?,?)")
        .run(
          token,
          specification,
          JSON.stringify(envelope),
          kind,
          worker.card.id,
          Date.now(),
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
      if (!this.ownsEnvelope(env)) continue;
      const receivedAt=Date.now();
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
        .prepare("INSERT OR IGNORE INTO inbox(id,envelope,payload,receivedAt) VALUES(?,?,?,?)")
        .run(env.from + "/" + env.id, JSON.stringify(env), payload, receivedAt);
      await this.agent.ack(env);
    }
  }
  async status(token: string, query = true) {
    if(this.db.prepare("SELECT token FROM routes WHERE token=?").get(token))return this.routeStatus(token);
    const row = this.db.prepare("SELECT * FROM jobs WHERE token=?").get(token);
    if (!row) throw Error("Unknown local job.");
    const request: Envelope = JSON.parse(String(row["envelope"]));
    const m = this.workers.find((m) => m.card.id === row["worker"])!;
    if(!verifyEnvelope(request)||request.from!==this.agent.card.id||request.fromSig!==this.agent.card.sig||!m||request.to!==m.card.id)throw Error("Invalid or cross-requester saved job.");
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
    if(row["kind"]==="health") {
      verifyManifest(m);
      const replies=new Map<string,{health:{observedAt:number};receivedAt:number|null}>();
      for(const r of this.db.prepare("SELECT envelope,receivedAt FROM inbox").all()) {const env:Envelope=JSON.parse(String(r["envelope"]));if(env.from!==m.card.id||env.to!==this.agent.card.id||env.exp>request.exp)continue;
        try{const p=this.agent.open(env,m.card);if(p.kind!=="text")continue;const h=parseWorkerHealth(p.body);if(!h||h.queryId!==request.id||h.capability!==m.capability||h.observedAt<request.ts-2000||h.observedAt>Date.now()+2000||Date.now()-h.observedAt>=60000||env.exp>h.observedAt+60000)continue;const key=JSON.stringify(h),prev=replies.get(key),at=r["receivedAt"]===null?null:Number(r["receivedAt"]);replies.set(key,{health:h,receivedAt:at===null?prev?.receivedAt??null:Math.min(prev?.receivedAt??at,at)});}catch{}
      }
      const h=replies.size===1?[...replies.values()][0]:null;this.record(this.agent.card.id,m.card.id,request.id,h?"reply":Date.now()>=request.exp?"timeout":"attempt",h?.receivedAt!==null&&h?.receivedAt!==undefined&&row["dispatchedAt"]!==null?Math.max(0,h.receivedAt-Number(row["dispatchedAt"])):null,h?.health.observedAt??null);
      return {jobId:token,requestId:request.id,state:replies.size===1?"responsive recently":Date.now()>=request.exp?"timed out":"checking",replies:[...replies.values()].map(r=>r.health),note:"Recent response is not guaranteed online."};
    }
    if(row["kind"]==="quote") {
      verifyManifest(m);
      const terms=JSON.parse(String(row["specification"]))[2].terms;
      const inbox=this.db.prepare("SELECT envelope FROM inbox").all().map(r=>JSON.parse(String(r["envelope"])) as Envelope);
      const result=this.agent.compareQuotes({from:this.agent.card.id,terms,tickets:[{peer:m.card,request}]},inbox)[0];
      return {jobId:token,requestId:request.id,kind:"quote",state:result?.state==="offered"?"offered":result?.state==="declined"?"declined":result?.state==="expired"?"quote_expired":result?.state==="conflicting"?"conflicting":"queued",replies:result?.state==="offered"?[{payload:result.offer}]:result?.state==="declined"?[{payload:result.decline}]:[],note:"Only freshly authenticated, bound quotes are offered."};
    }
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
  async probeWorkers(token:string,ids:string[]) {
    if(!/^[a-zA-Z0-9_-]{1,59}$/.test(token)||!ids.length||ids.length>100||new Set(ids).size!==ids.length)throw Error("Choose distinct approved workers.");
    const results=[];
    for(const id of ids){const m=this.workers.find(w=>w.card.id===id);if(!m)throw Error("Worker is not locally approved.");verifyManifest(m);
      results.push(await this.submit(token+"_"+id,m,"health",workerHealthRequest(),60));}
    return results;
  }
  private record(requester:string,worker:string,request:string,outcome:string,latency:number|null,observed:number|null) {
    this.db.prepare("INSERT INTO observations VALUES(?,?,?,?,?,?) ON CONFLICT(requester,worker,request) DO UPDATE SET outcome=excluded.outcome,latency=excluded.latency,observed=excluded.observed WHERE (CASE observations.outcome WHEN 'reply' THEN 3 WHEN 'decline' THEN 2 WHEN 'timeout' THEN 1 ELSE 0 END) < (CASE excluded.outcome WHEN 'reply' THEN 3 WHEN 'decline' THEN 2 WHEN 'timeout' THEN 1 ELSE 0 END)").run(requester,worker,request,outcome,latency,observed);
    this.db.exec("DELETE FROM observations WHERE rowid NOT IN (SELECT rowid FROM observations ORDER BY rowid DESC LIMIT 200)");
  }
  async routeQuote(token:string,terms:RfqTerms,ids:string[],mode:"fastest"|"reliable"="fastest",timeoutMs=15000) {
    checkedTerms(terms);
    if(!/^[a-zA-Z0-9_-]{1,80}$/.test(token)||!ids.length||ids.length>3||new Set(ids).size!==ids.length||!["fastest","reliable"].includes(mode)||!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>60000)throw Error("Choose 1–3 distinct approved quote workers and a valid route timeout.");
    const specification=JSON.stringify([this.agent.card.id,terms,ids,mode,timeoutMs]);
    const existing=this.db.prepare("SELECT * FROM routes WHERE token=?").get(token);
    if(existing){if(existing["specification"]!==specification)throw Error("Job ID already bound to different route terms.");return this.routeStatus(token,true);}
    if(this.db.prepare("SELECT token FROM jobs WHERE token=?").get(token))throw Error("Job ID already bound to another job.");
    const stats=(id:string)=>{const rows=this.db.prepare("SELECT * FROM observations WHERE requester=? AND worker=?").all(this.agent.card.id,id);const replies=rows.filter(r=>r["outcome"]==="reply"),samples=replies.filter(r=>r["latency"]!==null).slice(-10);return {replies:replies.length,ratio:replies.length/Math.max(1,rows.length),latency:samples.length?samples.reduce((s,r)=>s+Number(r["latency"]),0)/samples.length:Infinity};};
    const workers=ids.map(id=>this.workers.find(m=>m.card.id===id&&m.capability==="quote")).filter((m):m is Manifest=>{if(!m)return false;try{verifyManifest(m);return true;}catch{return false;}}).filter(m=>m.markets.some(r=>r.pool===terms.pool&&r.inputMint===terms.inputMint&&r.outputMint===terms.outputMint&&r.mode===terms.mode&&BigInt(r.maxAmountAtoms)>=BigInt(terms.amountAtoms)&&r.maxSlippageBps>=terms.slippageBps));
    workers.sort((a,b)=>{const x=stats(a.card.id),y=stats(b.card.id);return Number(y.replies>0)-Number(x.replies>0)||(mode==="fastest"?x.latency-y.latency:y.ratio-x.ratio)||a.card.id.localeCompare(b.card.id);});
    if(!workers.length)throw Error("No compatible approved quote workers.");
    const round=this.agent.requestQuotes(terms,workers.map(m=>m.card));
    const state={version:1,requester:this.agent.card.id,round,workers,mode,timeoutMs,attempts:[],cancelled:false};
    this.db.prepare("INSERT OR IGNORE INTO routes VALUES(?,?,?)").run(token,specification,JSON.stringify(state));
    const accepted=this.db.prepare("SELECT specification FROM routes WHERE token=?").get(token);if(accepted?.["specification"]!==specification)throw Error("Job ID already bound to different route terms.");
    return this.routeStatus(token);
  }
  cancelRoute(token:string) {
    this.db.exec("BEGIN IMMEDIATE");try{const row=this.db.prepare("SELECT state FROM routes WHERE token=?").get(token);if(!row)throw Error("Unknown route.");const state=JSON.parse(String(row["state"]));state.cancelled=true;this.db.prepare("UPDATE routes SET state=? WHERE token=?").run(JSON.stringify(state),token);this.db.exec("COMMIT");return {jobId:token,state:"cancelled"};}catch(e){this.db.exec("ROLLBACK");throw e;}
  }
  private async routeStatus(token:string,retry=false) {
    await this.collect();
    let dispatch:Envelope|null=null;
    this.db.exec("BEGIN IMMEDIATE");
    let state:any,results:any[]=[];
    try {
      const row=this.db.prepare("SELECT state,specification FROM routes WHERE token=?").get(token);state=JSON.parse(String(row?.["state"]));
      const round=state?.round as QuoteRound;
      if(state.version!==1||state.requester!==this.agent.card.id||round.from!==this.agent.card.id||!Array.isArray(round.tickets)||!round.tickets.length||round.tickets.length>3||new Set(round.tickets.map(t=>t.peer.id)).size!==round.tickets.length||!Array.isArray(state.attempts)||state.attempts.length>round.tickets.length||typeof state.cancelled!=="boolean"||state.timeoutMs<1000||state.timeoutMs>60000)throw Error("Malformed saved route. Refusing dispatch.");
      checkedTerms(round.terms);
      const spec=JSON.parse(String(row?.["specification"]));if(spec[0]!==this.agent.card.id||!sameTerms(spec[1],round.terms)||spec[3]!==state.mode||spec[4]!==state.timeoutMs||round.tickets.some(t=>!spec[2].includes(t.peer.id)))throw Error("Saved route specification mismatch.");
      for(const t of round.tickets)if(!verifyEnvelope(t.request)||t.request.from!==this.agent.card.id||t.request.fromSig!==this.agent.card.sig||t.request.to!==t.peer.id)throw Error("Malformed original route envelope.");
      state.attempts.forEach((a:any,i:number)=>{if(a.id!==round.tickets[i]?.request.id||!Number.isSafeInteger(a.at))throw Error("Malformed route attempts.");});
      const inbox=this.db.prepare("SELECT envelope FROM inbox").all().map(r=>JSON.parse(String(r["envelope"])) as Envelope);
      results=this.agent.compareQuotes(round,inbox);
      for(const a of state.attempts){const t=round.tickets.find(t=>t.request.id===a.id)!;const r=results.find(r=>r.peer.id===t.peer.id);const outcome=r?.state==="offered"?"reply":r?.state==="declined"?"decline":Date.now()-a.at>=state.timeoutMs?"timeout":"attempt";
        let receivedAt:number|null=null;
        if(r?.state==="offered"||r?.state==="declined")for(const row of this.db.prepare("SELECT envelope,receivedAt FROM inbox WHERE receivedAt IS NOT NULL").all()) {
          const env=JSON.parse(String(row["envelope"])) as Envelope;
          const single=this.agent.compareQuotes({...round,tickets:[t]},[env])[0];
          if(single&&(single.state==="offered"||single.state==="declined")&&single.state===r.state&&JSON.stringify(single.state==="offered"?single.offer:single.decline)===JSON.stringify(r.state==="offered"?r.offer:r.decline))receivedAt=Math.min(receivedAt??Number(row["receivedAt"]),Number(row["receivedAt"]));
        }
        this.record(this.agent.card.id,t.peer.id,a.id,outcome,receivedAt===null?null:Math.max(0,receivedAt-a.at),r?.state==="offered"?r.offer.observedAt:null);
      }
      const i=state.attempts.length,last=state.attempts[i-1];const previous=last?results.find(r=>r.peer.id===round.tickets[i-1]?.peer.id):null;
      const hasOffer=state.attempts.some((a:any)=>{const t=round.tickets.find(t=>t.request.id===a.id);return results.some(r=>r.peer.id===t?.peer.id&&r.state==="offered");});
      const proceed=!hasOffer&&(!last||previous?.state==="declined"||previous?.state==="expired"||(previous?.state!=="offered"&&Date.now()-last.at>=state.timeoutMs));
      if(!state.cancelled&&i<round.tickets.length&&proceed){const ticket=round.tickets[i]!,approved=this.workers.find(w=>w.card.id===ticket.peer.id),saved=state.workers[i];
        if(!approved||approved.signature!==saved?.signature)throw Error("Saved worker approval changed.");verifyManifest(approved);
        if(!approved.markets.some(r=>r.pool===round.terms.pool&&r.inputMint===round.terms.inputMint&&r.outputMint===round.terms.outputMint&&r.mode===round.terms.mode&&BigInt(r.maxAmountAtoms)>=BigInt(round.terms.amountAtoms)&&r.maxSlippageBps>=round.terms.slippageBps))throw Error("Worker no longer compatible.");
        if(!temporalError(ticket.request)){state.attempts.push({id:ticket.request.id,at:Date.now(),reason:!last?"first eligible":previous?.state==="declined"?"decline":previous?.state==="expired"?"expired offer":"timeout"});dispatch=ticket.request;this.record(this.agent.card.id,ticket.peer.id,ticket.request.id,"attempt",null,null);}
      }
      if(retry&&!dispatch&&!hasOffer&&!state.cancelled&&state.attempts.length){const i=state.attempts.length-1,ticket=round.tickets[i]!,saved=state.workers[i],approved=this.workers.find(w=>w.card.id===ticket.peer.id&&w.signature===saved?.signature);if(!approved)throw Error("Saved worker approval changed.");verifyManifest(approved);if(!temporalError(ticket.request))dispatch=ticket.request;}
      this.db.prepare("UPDATE routes SET state=? WHERE token=?").run(JSON.stringify(state),token);this.db.exec("COMMIT");
    } catch(e){this.db.exec("ROLLBACK");throw e;}
    if(dispatch){try{await this.agent.deliver(dispatch);}catch{/* Same saved ID remains retryable; never make a replacement request. */}}
    return {jobId:token,state:state.cancelled?"cancelled":results.some(r=>r.state==="offered")?"offered":state.attempts.length===state.round.tickets.length?"awaiting_final_reply":"routing",trail:state.attempts,replies:results,note:"Indicative quotes only. Terms reach each contacted approved worker. No wallet tools or fees."};
  }

}
