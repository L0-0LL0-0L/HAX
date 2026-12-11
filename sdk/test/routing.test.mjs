import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { HaxAgent } from "../dist/sdk/node.js";
import { AgentClient } from "../dist/sdk/agent-client.js";
import { createManifest } from "../dist/sdk/manifest.js";
import { QuoteWorker, DecisionJournal } from "../dist/sdk/worker.js";
import { PaperWorker } from "../dist/sdk/paper-worker.js";
const terms={pool:"5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",inputMint:"So11111111111111111111111111111111111111112",outputMint:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",mode:"exact_in",amountAtoms:"10000000",slippageBps:50};
const manifest=a=>createManifest(a.exportIdentity(),"quote",[{...terms,maxAmountAtoms:"1000000000",maxSlippageBps:100}]);
function mailbox(agent,records,delivered=[]){agent.deliver=async e=>{assert.equal(e.from,agent.card.id);records.set(e.from+"/"+e.id,e);delivered.push(e);return {result:"accepted",id:e.id};};agent.pull=async()=>[...records.values()].filter(e=>e.to===agent.card.id&&e.exp>Date.now());agent.ack=async e=>records.delete(e.from+"/"+e.id);}
const price=async t=>({estimateInAtoms:t.amountAtoms,estimateOutAtoms:"600000",minOutAtoms:"597000",feeAtoms:"1",feeMint:t.inputMint,priceImpactPct:"0",observedAt:Date.now()});
test("quote and paper health responders authenticate and durably reuse original reply across restarts",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"hax-health-"));const [rook,iris,paper,eve]=await Promise.all(["Rook","Iris","Paper","Eve"].map(n=>HaxAgent.create(n)));const records=new Map(),deliveries=[];[rook,iris,paper,eve].forEach(a=>mailbox(a,records,deliveries));
 const client=new AgentClient(rook,[manifest(iris),createManifest(paper.exportIdentity(),"paper",[])],join(dir,"client.sqlite"));
 const jobs=await client.probeWorkers("probe",[iris.card.id,paper.card.id]);assert.equal((await client.status(jobs[0].jobId)).state,"checking");
 const qworker=()=>new QuoteWorker(iris,[rook.card],[{...terms,maxAmountAtoms:"1000000000",maxSlippageBps:100}],price,new DecisionJournal(join(dir,"decisions")));const pworker=()=>new PaperWorker(paper,[rook.card],price,join(dir,"paper.sqlite"));
 const original=(await iris.pull())[0];await qworker().runOnce();await pworker().runOnce();
 assert.equal((await client.status(jobs[0].jobId)).state,"responsive recently");assert.equal((await client.status(jobs[1].jobId)).state,"responsive recently");
 const response=deliveries.find(e=>e.from===iris.card.id);await rook.deliver(original);await qworker().runOnce();assert.ok(deliveries.filter(e=>e.from===iris.card.id).every(e=>JSON.stringify(e)===JSON.stringify(response)));
 const bad=eve.seal(iris.card,{kind:"text",body:JSON.stringify({kind:"worker_health_request_v1"})},60);await eve.deliver(bad);await qworker().runOnce();assert.equal((await eve.pull()).length,0);
 const req=(await paper.pull())[0];assert.equal(req,undefined);
});
test("offline first route falls back to second, restart/retry retains same IDs, cancellation and malformed state refuse dispatch",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"hax-route-"));const [rook,a,b]=await Promise.all(["Rook","A","B"].map(n=>HaxAgent.create(n)));const peers=[a,b].sort((x,y)=>x.card.id.localeCompare(y.card.id));const manifests=peers.map(manifest),records=new Map(),delivered=[];[rook,a,b].forEach(x=>mailbox(x,records,delivered));const path=join(dir,"jobs.sqlite"),client=()=>new AgentClient(rook,manifests,path);
 const first=await client().routeQuote("route",terms,peers.map(p=>p.card.id),"fastest",1000);assert.equal(first.trail.length,1);const id=first.trail[0].id;
 const retry=await client().routeQuote("route",terms,peers.map(p=>p.card.id),"fastest",1000);assert.equal(retry.trail[0].id,id);assert.equal(new Set(delivered.map(e=>e.id)).size,1);
 await new Promise(r=>setTimeout(r,1010));const fallback=await client().status("route");assert.equal(fallback.trail.length,2);assert.equal(fallback.trail[1].reason,"timeout");
 const worker=new QuoteWorker(peers[1],[rook.card],[{...terms,maxAmountAtoms:"1000000000",maxSlippageBps:100}],price,new DecisionJournal(join(dir,"decisions")));await worker.runOnce();const ranked=await client().status("route");assert.equal(ranked.state,"offered");assert.equal(ranked.replies[0].peer.id,peers[1].card.id);assert.equal(ranked.replies[0].offer.minOutAtoms,"597000");
 await assert.rejects(client().routeQuote("route",{...terms,amountAtoms:"1"},peers.map(p=>p.card.id),"fastest",1000));
 await client().routeQuote("cancel",terms,peers.map(p=>p.card.id),"fastest",1000);client().cancelRoute("cancel");await new Promise(r=>setTimeout(r,1010));assert.equal((await client().status("cancel")).trail.length,1);
 const db=new DatabaseSync(path);db.prepare("UPDATE routes SET state='{}' WHERE token='route'").run();await assert.rejects(client().status("route"),/Malformed/);
});
test("expired manifests excluded, requester-scoped SQLite route specs and max3 limits",async()=>{
 const dir=await mkdtemp(join(tmpdir(),"hax-limits-"));const [r,a,b,e]=await Promise.all(["R","A","B","E"].map(n=>HaxAgent.create(n)));const expired=createManifest(a.exportIdentity(),"quote",manifest(a).markets,Date.now()-8*86400000),live=manifest(b),records=new Map();[r,a,b,e].forEach(x=>mailbox(x,records));const path=join(dir,"jobs.sqlite"),c=new AgentClient(r,[expired,live],path);const job=await c.routeQuote("one",terms,[a.card.id,b.card.id]);assert.equal(job.trail.length,1);assert.equal((await a.pull()).length,0);assert.equal((await b.pull()).length,1);await assert.rejects(new AgentClient(e,[live],path).routeQuote("one",terms,[b.card.id]),/different/);await assert.rejects(c.routeQuote("bad",terms,[b.card.id,b.card.id]));await assert.rejects(c.routeQuote("max",terms,["1","2","3","4"]));
});
test("single-worker status reauthenticates expiry and conflicts instead of trusting cached offers",async()=>{
 const [r,a]=await Promise.all(["R","A"].map(n=>HaxAgent.create(n)));const records=new Map();[r,a].forEach(x=>mailbox(x,records));const client=new AgentClient(r,[manifest(a)],":memory:"),job=await client.requestQuote("single",a.card.id,terms),request=(await a.pull())[0];
 const observedAt=Date.now(),validUntil=observedAt+1100,p={...await price(terms),kind:"rfq_offer",requestId:request.id,terms,observedAt,validUntil};await a.deliver(a.sealUntil(r.card,p,validUntil));assert.equal((await client.status("single")).state,"offered");await new Promise(resolve=>setTimeout(resolve,1110));assert.equal((await client.status("single")).state,"quote_expired");
});
test("spoofed health, wrong query and stale observations never become responsive",async()=>{
 const [r,a,e]=await Promise.all(["R","A","E"].map(n=>HaxAgent.create(n)));const records=new Map();[r,a,e].forEach(x=>mailbox(x,records));const client=new AgentClient(r,[manifest(a)],":memory:"),jobs=await client.probeWorkers("check",[a.card.id]),request=(await a.pull())[0],base={kind:"worker_health_v1",queryId:request.id,capability:"quote",observedAt:Date.now()};
 for(const p of [{...base,queryId:"0".repeat(32)},{...base,observedAt:request.ts-2001},{...base,observedAt:Date.now()+10000}])await a.deliver(a.sealUntil(r.card,{kind:"text",body:JSON.stringify(p)},request.exp));
 await e.deliver(e.sealUntil(r.card,{kind:"text",body:JSON.stringify(base)},request.exp));assert.equal((await client.status(jobs[0].jobId)).state,"checking");
});

test("late earlier offer blocks third disclosure; first received RTT uses actual later dispatch and survives polling/restart",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"hax-late-")),[r,...peers]=await Promise.all(["R","A","B","C"].map(n=>HaxAgent.create(n)));
 peers.sort((a,b)=>a.card.id.localeCompare(b.card.id));const manifests=peers.map(manifest),records=new Map(),delivered=[];[r,...peers].forEach(a=>mailbox(a,records,delivered));
 const originalNow=Date.now;let now=originalNow();Date.now=()=>now;t.after(()=>{Date.now=originalNow;});const start=now,path=join(dir,"client.sqlite"),client=()=>new AgentClient(r,manifests,path),ids=peers.map(p=>p.card.id);
 const first=await client().routeQuote("late",terms,ids,"fastest",15000);now+=15000;const second=await client().status("late");assert.equal(second.trail.length,2);
 now=start+32000;const request=(await peers[0].pull())[0];
 const offer={...await price(terms),kind:"rfq_offer",requestId:request.id,terms,observedAt:start-1000,validUntil:start+59000};await peers[0].deliver(peers[0].sealUntil(r.card,offer,offer.validUntil));
 const offered=await client().status("late");assert.equal(offered.state,"offered");assert.equal(offered.trail.length,2);assert.equal((await peers[2].pull()).length,0);
 const db=new DatabaseSync(path),row=()=>db.prepare("SELECT * FROM observations WHERE requester=? AND worker=? AND request=?").get(r.card.id,peers[0].card.id,first.trail[0].id);
 assert.equal(row().latency,32000);assert.equal(row().observed,start-1000);
 now+=1000;const laterRequest=(await peers[1].pull())[0],laterOffer={...offer,requestId:laterRequest.id};await peers[1].deliver(peers[1].sealUntil(r.card,laterOffer,laterOffer.validUntil));await client().status("late");
 const later=db.prepare("SELECT * FROM observations WHERE requester=? AND worker=?").get(r.card.id,peers[1].card.id);assert.equal(later.latency,18000); // 33000 receipt - 15000 dispatch, not seal at zero.
 now+=10000;await client().status("late");await client().routeQuote("late",terms,ids,"fastest",15000);assert.equal(row().latency,32000);assert.equal((await peers[2].pull()).length,0);assert.equal(new Set(delivered.filter(e=>e.from===r.card.id).map(e=>e.id)).size,2);
});

test("SQLite migration preserves old ciphertexts with unknown RTT; first collection and health RTT are stable",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"hax-receipt-")),[r,a]=await Promise.all(["R","A"].map(n=>HaxAgent.create(n))),path=join(dir,"client.sqlite"),db=new DatabaseSync(path);
 db.exec("CREATE TABLE inbox(id TEXT PRIMARY KEY,envelope TEXT NOT NULL,payload TEXT);CREATE TABLE jobs(token TEXT PRIMARY KEY,specification TEXT NOT NULL,envelope TEXT NOT NULL,kind TEXT NOT NULL,worker TEXT NOT NULL)");
 db.exec("CREATE TABLE observations(requester TEXT,worker TEXT,request TEXT,outcome TEXT,latency INTEGER,observed INTEGER,PRIMARY KEY(requester,worker,request))");db.prepare("INSERT INTO observations VALUES(?,?,?,?,?,?)").run(r.card.id,a.card.id,"legacy-reply","reply",999999,Date.now());
 const legacy=a.seal(r.card,{kind:"text",body:"legacy"},60);db.prepare("INSERT INTO inbox VALUES(?,?,?)").run(a.card.id+"/"+legacy.id,JSON.stringify(legacy),null);
 const records=new Map();[r,a].forEach(x=>mailbox(x,records));const originalNow=Date.now;let now=originalNow();Date.now=()=>now;t.after(()=>{Date.now=originalNow;});const at=now,manifests=[manifest(a)],client=()=>new AgentClient(r,manifests,path);
 const job=(await client().probeWorkers("health",[a.card.id]))[0],request=(await a.pull())[0];
 assert.equal(db.prepare("SELECT latency,outcome FROM observations WHERE request='legacy-reply'").get().latency,null);assert.equal(db.prepare("SELECT outcome FROM observations WHERE request='legacy-reply'").get().outcome,"reply");
 assert.equal(db.prepare("SELECT receivedAt,envelope FROM inbox WHERE id=?").get(a.card.id+"/"+legacy.id).receivedAt,null);assert.equal(db.prepare("SELECT envelope FROM inbox WHERE id=?").get(a.card.id+"/"+legacy.id).envelope,JSON.stringify(legacy));
 now+=350;const p={kind:"worker_health_v1",queryId:request.id,capability:"quote",observedAt:at-1000},response=a.sealUntil(r.card,{kind:"text",body:JSON.stringify(p)},at+59000);await a.deliver(response);
 assert.equal((await client().status(job.jobId)).state,"responsive recently");const id=a.card.id+"/"+response.id;assert.equal(db.prepare("SELECT receivedAt FROM inbox WHERE id=?").get(id).receivedAt,at+350);
 now+=10000;await a.deliver(response);await client().status(job.jobId);assert.equal(db.prepare("SELECT receivedAt FROM inbox WHERE id=?").get(id).receivedAt,at+350);
 const observation=db.prepare("SELECT latency,observed FROM observations WHERE request=?").get(request.id);assert.equal(observation.latency,350);assert.equal(observation.observed,at-1000);assert.equal(client().listWorkers()[0].localHistory.recentLatencyMs,350);
});
