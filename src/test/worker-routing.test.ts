import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createIdentity, seal, setKem, signCard, type Identity, type Envelope } from "../lib/hax-crypto";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import { compatibleWorker, createManifest, verifyManifest } from "../lib/worker-manifest";
import { evaluateProbe, healthRequest } from "../lib/worker-health";
import { evaluateRound, type RfqRound, type RfqTerms, type RfqOfferPayload } from "../lib/rfq-browser";
import { loadRoutes, nextDispatch, orderWorkers, recordObservation, workerStats, type Route } from "../lib/worker-routing";
import { checkHandoffPreview, previewAcknowledgementKey, selectHandoff } from "../lib/quote-handoff";
import { SOL_MINT, USDC_MINT, TRADE_POOL, type TradePreview } from "../lib/mainnet-trade";
let rook:Identity,a:Identity,b:Identity,eve:Identity;
beforeAll(async()=>{setKem(await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm")));[rook,a,b,eve]=["Rook","A","B","Eve"].map(createIdentity) as [Identity,Identity,Identity,Identity];});
const terms:RfqTerms={pool:TRADE_POOL,inputMint:SOL_MINT,outputMint:USDC_MINT,mode:"exact_in",amountAtoms:"10000000",slippageBps:50};
const manifest=(i:Identity,t=terms,at=Date.now())=>createManifest(i,"quote",[{...t,maxAmountAtoms:"1000000000",maxSlippageBps:100}],at);
function fixture(t=terms,at=Date.now()){
  const workers=[manifest(a,t,at),manifest(b,t,at)],peers=workers.map(m=>{const env=seal(rook,m.card,{kind:"rfq",terms:t},300000,at);return {peerId:m.card.id,peerName:m.card.name,peerSig:m.card.sig,requestId:env.id,requestExp:env.exp,sentAt:env.ts,deliveryStatus:"pending" as const,envelope:env};});
  const round:RfqRound={id:peers[0]!.requestId,createdAt:at,senderId:rook.id,terms:t,peers};
  const sent=Object.fromEntries(peers.map(l=>[l.requestId,{from:rook.id,to:l.peerId,exp:l.requestExp,payload:{kind:"rfq" as const,terms:t}}]));
  const route:Route={version:1,round,workers,mode:"fastest",timeoutMs:15000,attempts:[],cancelled:false};
  const ctx={sender:rook,sent,relayRecords:[] as Array<{env:Envelope;acceptedAt:number}>,now:at};return {route,round,ctx};
}
function offer(f:ReturnType<typeof fixture>,peer=a,at=f.ctx.now){const l=f.round.peers.find(l=>l.peerId===peer.id)!;const p:RfqOfferPayload={kind:"rfq_offer",requestId:l.requestId,terms:f.round.terms,estimateInAtoms:f.round.terms.amountAtoms,estimateOutAtoms:"600000",minOutAtoms:"597000",feeAtoms:"1",feeMint:f.round.terms.inputMint,priceImpactPct:"0",observedAt:at,validUntil:at+60000};const env=seal(peer,signCard(rook),p,60000,at);f.ctx.relayRecords.push({env,acceptedAt:at});return p;}
describe("worker manifests and authenticated health",()=>{
 it("verifies signatures/card and excludes expired, incompatible size and slippage",()=>{const m=manifest(a);expect(verifyManifest(m).card.id).toBe(a.id);expect(()=>verifyManifest({...m,capability:"paper"})).toThrow();expect(()=>verifyManifest({...m,card:{...m.card,kem:b.kem}})).toThrow();expect(compatibleWorker(m,terms,m.expiresAt)).toBeNull();expect(compatibleWorker(m,{...terms,amountAtoms:"1000000001"})).toBeNull();expect(compatibleWorker(m,{...terms,slippageBps:101})).toBeNull();});
 it("accepts only signed trusted fresh exact-query recipient replies; dedups identical response",()=>{const now=Date.now(),m=manifest(a,terms,now),request=seal(rook,m.card,healthRequest(),60000,now),p={kind:"worker_health_v1",queryId:request.id,capability:"quote",observedAt:now+10};const env=seal(a,signCard(rook),{kind:"text",body:JSON.stringify(p)},59980,now+10);const q={manifest:m,request};expect(evaluateProbe(q,rook,[env,env],now+20).state).toBe("responsive recently");for(const bad of [{...p,queryId:"a".repeat(32)},{...p,observedAt:now-2001},{...p,observedAt:now+2021},{...p,capability:"paper"}]){const e=seal(a,signCard(rook),{kind:"text",body:JSON.stringify(bad)},59000,now);expect(evaluateProbe(q,rook,[e],now+20).state).toBe("checking");}expect(evaluateProbe(q,rook,[seal(eve,signCard(rook),{kind:"text",body:JSON.stringify(p)},59000,now)],now+20).state).toBe("checking");expect(evaluateProbe(q,eve,[env],now+20).state).toBe("checking");expect(evaluateProbe(q,rook,[env],now+60001).state).toBe("timed out");expect(evaluateProbe(q,rook,[],now).state).toBe("checking");});
});
describe("durable bounded worker routing",()=>{
 it("falls back from offline first to second after 15 seconds, never dispatches before timeout",()=>{const f=fixture();expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now)?.index).toBe(0);f.route.attempts=[{requestId:f.round.peers[0]!.requestId,at:f.ctx.now,reason:"first"}];expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now+14999)).toBeNull();expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now+15000)?.index).toBe(1);});
 it("falls back on decline and expired offer, but holds while fresh offer is valid",()=>{const f=fixture();f.route.attempts=[{requestId:f.round.peers[0]!.requestId,at:f.ctx.now,reason:"first"}];offer(f);expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now+16000)).toBeNull();f.ctx.now+=60001;expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now)?.reason).toBe("expired offer/request");const g=fixture();g.route.attempts=[{requestId:g.round.peers[0]!.requestId,at:g.ctx.now,reason:"first"}];g.ctx.relayRecords.push({env:seal(a,signCard(rook),{kind:"rfq_decline",requestId:g.round.peers[0]!.requestId,code:"policy"},300000,g.ctx.now),acceptedAt:g.ctx.now});expect(nextDispatch(g.route,evaluateRound(g.round,g.ctx),g.ctx.now)?.reason).toBe("explicit decline");});
 it("recovery keeps byte-identical requests; cancellation and malformed state fail closed",()=>{const f=fixture();const json=JSON.stringify([f.route]);const loaded=loadRoutes({getItem:()=>json});expect(loaded[0]?.round.peers[0]?.envelope).toEqual(f.round.peers[0]?.envelope);expect(nextDispatch({...f.route,cancelled:true},evaluateRound(f.round,f.ctx))).toBeNull();for(const bad of [{...f.route,workers:[]},{...f.route,round:{...f.round,senderId:eve.id}},{...f.route,attempts:[{requestId:"bad",at:0,reason:"bad"}]}])expect(loadRoutes({getItem:()=>JSON.stringify([bad])})).toEqual([]);});
 it("uses deterministic scoped observed history, dedup and bounded records without inventing replies",()=>{const f=fixture();let h=recordObservation([],{requester:rook.id,worker:b.id,requestId:"one",attemptedAt:1,outcome:"reply",latencyMs:100,observedAt:2});h=recordObservation(h,{...h[0]!,outcome:"timeout"});expect(h).toHaveLength(1);expect(workerStats(h,rook.id,b.id).replies).toBe(1);expect(workerStats(h,eve.id,b.id).attempts).toBe(0);expect(orderWorkers(f.route.workers,terms,h,rook.id,"fastest")[0]?.card.id).toBe(b.id);expect(orderWorkers(f.route.workers,terms,h,rook.id,"reliable")[0]?.card.id).toBe(b.id);for(let i=0;i<250;i++)h=recordObservation(h,{requester:rook.id,worker:b.id,requestId:String(i),attemptedAt:i,outcome:"attempt"});expect(h).toHaveLength(200);});
});
describe("safe quote to mainnet handoff",()=>{
 it.each(["SOL_TO_USDC","USDC_TO_SOL"] as const)("accepts verified exact-in %s and binds deteriorated minimum acknowledgement to exact preview",side=>{const t=side==="SOL_TO_USDC"?terms:{...terms,inputMint:USDC_MINT,outputMint:SOL_MINT};const f=fixture(t);offer(f);const h=selectHandoff(f.round,f.ctx,f.round.peers[0]!.requestId,rook.id);expect(h.side).toBe(side);const p={owner:"test",side,pool:TRADE_POOL,amountAtoms:t.amountAtoms,slippageBps:t.slippageBps,minOutAtoms:"596999",transaction:"bytes",expiresAt:f.ctx.now+10000} as TradePreview;expect(()=>checkHandoffPreview(h,p,"",f.ctx.now)).toThrow("Acknowledge");const ack=previewAcknowledgementKey(h,p);expect(()=>checkHandoffPreview(h,p,ack,f.ctx.now)).not.toThrow();expect(()=>checkHandoffPreview(h,{...p,transaction:"changed"},ack,f.ctx.now)).toThrow();expect(()=>checkHandoffPreview(h,{...p,owner:"different"},ack,f.ctx.now)).toThrow();expect(()=>checkHandoffPreview(h,p,ack,h.expiresAt)).toThrow("expired");expect(()=>checkHandoffPreview(h,{...p,amountAtoms:"1"},ack,f.ctx.now)).toThrow("terms changed");});
 it("rejects wrong pool, exact-out, stale offers, missing original, wrong requester and release caps",()=>{const f=fixture();offer(f);expect(()=>selectHandoff(f.round,f.ctx,f.round.peers[0]!.requestId,eve.id)).toThrow("requester changed");expect(()=>selectHandoff(f.round,{...f.ctx,sent:{}},f.round.peers[0]!.requestId,rook.id)).toThrow("verified");expect(()=>selectHandoff(f.round,{...f.ctx,now:f.ctx.now+60001},f.round.peers[0]!.requestId,rook.id)).toThrow();for(const t of [{...terms,pool:SOL_MINT},{...terms,slippageBps:101},{...terms,amountAtoms:"1000000001"}]){const g=fixture(t);const p=offer(g);p.minOutAtoms="600000";g.ctx.relayRecords=[{env:seal(a,signCard(rook),p,60000,g.ctx.now),acceptedAt:g.ctx.now}];expect(()=>selectHandoff(g.round,g.ctx,g.round.peers[0]!.requestId,rook.id)).toThrow();}const out=fixture({...terms,mode:"exact_out",amountAtoms:"600000"});const l=out.round.peers[0]!;out.ctx.relayRecords=[{env:seal(a,signCard(rook),{kind:"rfq_offer",terms:out.round.terms,requestId:l.requestId,estimateInAtoms:"10000000",estimateOutAtoms:"600000",maxInAtoms:"10050000",feeAtoms:"1",feeMint:SOL_MINT,priceImpactPct:"0",observedAt:out.ctx.now,validUntil:out.ctx.now+60000},60000,out.ctx.now),acceptedAt:out.ctx.now}];expect(()=>selectHandoff(out.round,out.ctx,l.requestId,rook.id)).toThrow("exact-in");});
});

describe("persisted probe and route retry authorization",()=>{
 it("malformed probes are discarded and cannot crash evaluation",async()=>{const {validProbe}=await import("../lib/worker-health");for(const p of [{request:{from:"x"},manifest:{}},{request:null,manifest:null},null])expect(validProbe(p)).toBe(false);});
 it("unattempted, cancelled, expired or removed approvals cannot retry routed ciphertext",async()=>{const {authorizedRouteRetry}=await import("../lib/worker-routing"),f=fixture(),id=f.round.peers[0]!.requestId;expect(()=>authorizedRouteRetry(f.route,id,f.route.workers)).toThrow();f.route.attempts=[{requestId:id,at:f.ctx.now,reason:"first"}];expect(authorizedRouteRetry(f.route,id,f.route.workers)).toEqual(f.round.peers[0]!.envelope);expect(()=>authorizedRouteRetry({...f.route,cancelled:true},id,f.route.workers)).toThrow();expect(()=>authorizedRouteRetry(f.route,id,[])).toThrow();expect(()=>authorizedRouteRetry(f.route,id,f.route.workers,f.round.peers[0]!.requestExp)).toThrow();});
});

it("keeps observed decline and timeout outcomes idempotent instead of degrading to pending",()=>{const row={requester:rook.id,worker:a.id,requestId:"decline",attemptedAt:1,outcome:"decline" as const};const h=recordObservation([],row);expect(recordObservation(h,{...row,outcome:"timeout"})).toEqual(h);expect(recordObservation(h,{...row,outcome:"attempt"})).toEqual(h);expect(recordObservation(h,{...row,outcome:"reply",observedAt:2,latencyMs:1})[0]?.outcome).toBe("reply");});

it("a late first-worker quote stops third-worker disclosure while the second is pending",()=>{
 const f=fixture(),third=manifest(eve,terms,f.ctx.now),env=seal(rook,third.card,{kind:"rfq",terms},300000,f.ctx.now);
 f.route.workers.push(third);f.round.peers.push({peerId:eve.id,peerName:eve.name,peerSig:eve.sig,requestId:env.id,requestExp:env.exp,sentAt:env.ts,deliveryStatus:"pending",envelope:env});
 f.ctx.sent[env.id]={from:rook.id,to:eve.id,exp:env.exp,payload:{kind:"rfq",terms}};
 f.route.attempts=f.round.peers.slice(0,2).map((l,i)=>({requestId:l.requestId,at:f.ctx.now+i*15000,reason:i?"timeout":"first"}));
 f.ctx.now+=32000;offer(f,a,f.ctx.now-1000);
 expect(evaluateRound(f.round,f.ctx).peers[0]?.state).toBe("offered");
 expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now)).toBeNull();
 f.ctx.now+=60001;expect(nextDispatch(f.route,evaluateRound(f.round,f.ctx),f.ctx.now)?.index).toBe(2);
});

it("unbound originals and malformed saved terms cannot dispatch",()=>{
 const f=fixture();expect(nextDispatch(f.route,evaluateRound(f.round,{...f.ctx,sent:{}}))).toBeNull();
 expect(loadRoutes({getItem:()=>JSON.stringify([{...f.route,round:{...f.round,terms:{...terms,amountAtoms:"1e7"}}}])})).toEqual([]);
});

it("first local acceptedAt minus actual later-leg dispatch is stable RTT, not snapshot or seal time",async()=>{
 const {routeObservations}=await import("../lib/worker-routing"),f=fixture(),sealedAt=f.ctx.now;
 f.route.attempts=f.round.peers.map((l,i)=>({requestId:l.requestId,at:sealedAt+i*15000,reason:i?"timeout":"first"}));
 const p=offer(f,b,sealedAt-1000),response=f.ctx.relayRecords[0]!;response.acceptedAt=sealedAt+15300;f.ctx.now=sealedAt+16000;
 const env=seal(b,signCard(rook),p,p.validUntil-(sealedAt+15500),sealedAt+15500);f.ctx.relayRecords.push({env,acceptedAt:sealedAt+15600});
 const rows=routeObservations(f.route,evaluateRound(f.round,f.ctx),f.ctx.now),reply=rows.find(r=>r.worker===b.id)!;
 expect(reply.outcome).toBe("reply");expect(reply.observedAt).toBe(sealedAt-1000);expect(reply.latencyMs).toBe(300);expect(reply.attemptedAt).toBe(sealedAt+15000);
 const history=recordObservation([],reply);expect(recordObservation(history,{...reply,latencyMs:40000})).toEqual(history);
 const request=seal(rook,signCard(a),healthRequest(),60000,sealedAt),probe={manifest:manifest(a,terms,sealedAt),request,dispatchedAt:sealedAt+10};
 const health=seal(a,signCard(rook),{kind:"text",body:JSON.stringify({kind:"worker_health_v1",queryId:request.id,capability:"quote",observedAt:sealedAt-1000})},58000,sealedAt);
 const inbox=[{env:health,acceptedAt:sealedAt+210}];
 expect(evaluateProbe(probe,rook,inbox,sealedAt+1000).latencyMs).toBe(200);expect(evaluateProbe(probe,rook,inbox,sealedAt+5000).latencyMs).toBe(200);
});
