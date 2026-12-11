import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createIdentity, seal, setKem, type Identity } from "../lib/hax-crypto";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import { createManifest } from "../lib/worker-manifest";
import { HISTORY_KEY, PROBES_KEY, ROUTES_KEY, WORKERS_KEY, type Route } from "../lib/worker-routing";
import { type RfqTerms, type SentLookup } from "../lib/rfq-browser";
import { WorkerRouter } from "../components/hax/apps/WorkerRouter";
const state=vi.hoisted(()=>({identities:[] as Identity[],snap:{sent:{} as SentLookup,relay:{state:{records:{}}},tick:0},sync:vi.fn(),put:vi.fn()}));
vi.mock("../lib/hax-store",()=>({useHax:()=>state.snap,getSnap:()=>state.snap,localIdentity:(id:string)=>state.identities.find(i=>i.id===id),addContact:vi.fn(),sendSealed:vi.fn()}));
vi.mock("../lib/browser-mailbox",()=>({syncHostedInbox:state.sync,putMailboxEnvelope:state.put}));
let rook:Identity,other:Identity,worker:Identity;
const terms:RfqTerms={pool:"5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",inputMint:"So11111111111111111111111111111111111111112",outputMint:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",mode:"exact_in",amountAtoms:"10000000",slippageBps:50};
const ok={ok:true,pulled:0,acked:0,stored:0,errors:[]};
beforeAll(async()=>{setKem(await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm")));[rook,other,worker]=["Rook","Other","Worker"].map(createIdentity) as [Identity,Identity,Identity];state.identities=[rook,other];});
beforeEach(()=>{localStorage.clear();state.snap.sent={};state.sync.mockReset().mockResolvedValue(ok);state.put.mockReset().mockResolvedValue({ok:true,result:"accepted"});});
afterEach(()=>cleanup());
function route(sender=rook):Route{
 const m=createManifest(worker,"quote",[{...terms,maxAmountAtoms:"1000000000",maxSlippageBps:100}]),e=seal(sender,m.card,{kind:"rfq",terms},300000);
 state.snap.sent[e.id]={from:sender.id,to:m.card.id,exp:e.exp,payload:{kind:"rfq",terms}};
 return {version:1,mode:"fastest",workers:[m],timeoutMs:15000,attempts:[],cancelled:false,round:{routeOwned:true,id:e.id,senderId:sender.id,createdAt:e.ts,terms,peers:[{peerId:m.card.id,peerName:m.card.name,peerSig:m.card.sig,requestId:e.id,requestExp:e.exp,sentAt:e.ts,envelope:e,deliveryStatus:"pending"}]}};
}
function save(routes:Route[]){localStorage.setItem(ROUTES_KEY,JSON.stringify(routes));localStorage.setItem(WORKERS_KEY,JSON.stringify(routes[0]!.workers));}
async function flush(){await act(async()=>{for(let i=0;i<8;i++)await Promise.resolve();});}
function resume(){fireEvent.click(screen.getByRole("button",{name:"Refresh / resume routing"}));}
it("only progresses current sender and invalidates an awaited sync even after switching away and back",async()=>{
 const first=route(),second=route(other);save([first,second]);let resolve!:(r:typeof ok)=>void;
 state.sync.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));
 const props={terms,onRound:vi.fn()},view=render(<WorkerRouter {...props} senderId={rook.id}/>);resume();expect(state.sync).toHaveBeenCalledWith(rook);
 view.rerender(<WorkerRouter {...props} senderId={other.id}/>);view.rerender(<WorkerRouter {...props} senderId={rook.id}/>);await act(async()=>resolve(ok));await flush();
 expect(state.put).not.toHaveBeenCalled();expect(screen.getByText(/Requester changed. Routing paused/)).toBeVisible();
 resume();await flush();expect(state.put).toHaveBeenCalledTimes(1);expect(state.put.mock.calls[0]?.[0].from).toBe(rook.id);
 expect(JSON.parse(localStorage.getItem(ROUTES_KEY)!)[1].attempts).toHaveLength(0);
});
it("valid-shaped but changed saved terms stop at verified original binding",async()=>{
 const r=route();r.round.terms={...terms,amountAtoms:"1"};save([r]);render(<WorkerRouter senderId={rook.id} terms={terms} onRound={vi.fn()}/>);resume();await flush();
 expect(state.put).not.toHaveBeenCalled();expect(screen.getByText(/Route stopped: verified original sent RFQ binding/)).toBeVisible();expect(JSON.parse(localStorage.getItem(ROUTES_KEY)!)[0].cancelled).toBe(true);
});
it("offline progress and explicit inbox refresh show notes rather than unhandled rejections",async()=>{
 save([route()]);state.sync.mockRejectedValue(new Error("offline"));render(<WorkerRouter senderId={rook.id} terms={terms} onRound={vi.fn()}/>);resume();await flush();
 expect(screen.getByText(/Worker inbox or routing unavailable/)).toBeVisible();expect(state.put).not.toHaveBeenCalled();
 fireEvent.click(screen.getByRole("button",{name:"Refresh worker inbox"}));await flush();expect(screen.getByText(/Worker inbox unavailable. Retry refresh/)).toBeVisible();
});
it("delivery completion uses latest onRound callback rather than stale effect closure",async()=>{
 save([route()]);let resolve!:(r:unknown)=>void;state.put.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));
 const old=vi.fn(),latest=vi.fn(),view=render(<WorkerRouter senderId={rook.id} terms={terms} onRound={old}/>);resume();await flush();expect(state.put).toHaveBeenCalledTimes(1);
 view.rerender(<WorkerRouter senderId={rook.id} terms={terms} onRound={latest}/>);await act(async()=>resolve({ok:true,result:"accepted"}));await flush();expect(old).not.toHaveBeenCalled();expect(latest).toHaveBeenCalledTimes(1);
});
it("saved attempt retries recheck requester and approval after every await; probe retries also need current approval",async()=>{
 const r=route();r.attempts=[{requestId:r.round.peers[0]!.requestId,at:Date.now(),reason:"first"}];save([r]);
 const q={manifest:r.workers[0]!,request:seal(rook,r.workers[0]!.card,{kind:"text",body:JSON.stringify({kind:"worker_health_request_v1"})},60000)};localStorage.setItem(PROBES_KEY,JSON.stringify([q]));
 render(<WorkerRouter senderId={rook.id} terms={terms} onRound={vi.fn()}/>);localStorage.setItem(WORKERS_KEY,"[]");
 fireEvent.click(screen.getByRole("button",{name:"Retry saved attempts"}));await flush();expect(state.put).not.toHaveBeenCalled();expect(screen.getByText(/Current approved compatible worker manifest required/)).toBeVisible();
 fireEvent.click(screen.getByRole("button",{name:"Retry saved probe"}));await flush();expect(state.put).not.toHaveBeenCalled();expect(screen.getByText(/Saved probe expired, approval removed or requester changed/)).toBeVisible();
 expect(localStorage.getItem(HISTORY_KEY)).not.toBeNull();
});

it.each(["requester","approval"] as const)("saved multi-leg retry stops after awaited delivery when %s changes",async change=>{
 const r=route(),m=createManifest(other,"quote",[{...terms,maxAmountAtoms:"1000000000",maxSlippageBps:100}]),env=seal(rook,m.card,{kind:"rfq",terms},300000);r.workers.push(m);
 r.round.peers.push({peerId:m.card.id,peerName:m.card.name,peerSig:m.card.sig,requestId:env.id,requestExp:env.exp,sentAt:env.ts,envelope:env,deliveryStatus:"queued"});
 state.snap.sent[env.id]={from:rook.id,to:m.card.id,exp:env.exp,payload:{kind:"rfq",terms}};r.attempts=r.round.peers.map(p=>({requestId:p.requestId,at:Date.now(),reason:"saved"}));save([r]);
 let resolve!:(value:unknown)=>void;state.put.mockImplementationOnce(()=>new Promise(r=>{resolve=r;}));const props={terms,onRound:vi.fn()},view=render(<WorkerRouter {...props} senderId={rook.id}/>);
 fireEvent.click(screen.getByRole("button",{name:"Retry saved attempts"}));await flush();expect(state.put).toHaveBeenCalledTimes(1);
 if(change==="requester")view.rerender(<WorkerRouter {...props} senderId={other.id}/>);else localStorage.setItem(WORKERS_KEY,"[]");
 await act(async()=>resolve({ok:true,result:"accepted"}));await flush();expect(state.put).toHaveBeenCalledTimes(1);
});
