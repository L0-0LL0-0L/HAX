import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createIdentity, seal, setKem, signCard, type Identity } from "../lib/hax-crypto";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import { type RfqRound, type RfqTerms, K_RFQ_ROUNDS } from "../lib/rfq-browser";
import { HISTORY_KEY } from "../lib/worker-routing";
import { QuoteDesk } from "../components/hax/apps/QuoteDesk";
const state=vi.hoisted(()=>({callbacks:[] as Array<(r:RfqRound)=>void>,identities:[] as Identity[],sync:vi.fn()}));
vi.mock("../components/hax/apps/WorkerRouter",()=>({WorkerRouter:({onRound}:{onRound:(r:RfqRound)=>void})=>{state.callbacks.push(onRound);return null;}}));
vi.mock("../lib/hax-store",()=>({useHax:()=>({ready:true,identities:state.identities,contacts:[],sent:{},relay:null,tick:0}),localIdentity:(id:string)=>state.identities.find(i=>i.id===id),nameOf:(id:string)=>id,sendSealed:vi.fn()}));
vi.mock("../lib/browser-mailbox",()=>({syncHostedInbox:state.sync,putMailboxEnvelope:vi.fn()}));
let rook:Identity,worker:Identity;
const terms:RfqTerms={pool:"5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",inputMint:"So11111111111111111111111111111111111111112",outputMint:"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",mode:"exact_in",amountAtoms:"10000000",slippageBps:50};
beforeAll(async()=>{setKem(await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm")));rook=createIdentity("Rook");worker=createIdentity("Worker");state.identities=[rook];});
beforeEach(()=>{localStorage.clear();state.callbacks=[];state.sync.mockReset();});afterEach(()=>cleanup());
function round():RfqRound{const env=seal(rook,signCard(worker),{kind:"rfq",terms},300000);return {routeOwned:true,id:env.id,createdAt:env.ts,senderId:rook.id,terms,peers:[{peerId:worker.id,peerSig:worker.sig,peerName:worker.name,requestId:env.id,sentAt:env.ts,requestExp:env.exp,envelope:env,deliveryStatus:"queued"}]};}
it("old routing callbacks merge with newer rounds without overwriting route-owned RTT history",async()=>{
 const a=round(),b=round(),history=[{requester:rook.id,worker:worker.id,requestId:a.peers[0]!.requestId,attemptedAt:a.createdAt+15000,outcome:"reply",latencyMs:123,observedAt:a.createdAt-1000}];localStorage.setItem(HISTORY_KEY,JSON.stringify(history));
 render(<QuoteDesk prefill={null} onHandoff={vi.fn()} onRequesterChange={vi.fn()}/>);const old=state.callbacks[0]!;
 await act(async()=>state.callbacks.at(-1)!(a));await act(async()=>old(b));
 expect(JSON.parse(localStorage.getItem(K_RFQ_ROUNDS)!).map((r:RfqRound)=>r.id)).toEqual([b.id,a.id]);expect(JSON.parse(localStorage.getItem(HISTORY_KEY)!)).toEqual(history);
});
it("Quote Desk refresh rejection recovers the button and surfaces an offline note",async()=>{
 localStorage.setItem(K_RFQ_ROUNDS,JSON.stringify([round()]));state.sync.mockRejectedValue(new Error("offline"));render(<QuoteDesk prefill={null} onHandoff={vi.fn()} onRequesterChange={vi.fn()}/>);
 fireEvent.click(screen.getByRole("button",{name:"Refresh inbox"}));await act(async()=>{for(let i=0;i<5;i++)await Promise.resolve();});
 expect(screen.getByText("Inbox unavailable. Retry refresh; saved requests are retained.")).toBeVisible();expect(screen.getByRole("button",{name:"Refresh inbox"})).toBeEnabled();
});
