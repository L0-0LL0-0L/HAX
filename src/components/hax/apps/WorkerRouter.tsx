import { useEffect, useRef, useState } from "react";
import { addContact, getSnap, localIdentity, sendSealed, useHax } from "@/lib/hax-store";
import { putMailboxEnvelope, syncHostedInbox } from "@/lib/browser-mailbox";
import { verifyManifest, type Manifest } from "@/lib/worker-manifest";
import { evaluateProbe, validProbe, healthRequest, type Probe } from "@/lib/worker-health";
import { evaluateRound, RFQ_REQUEST_TTL_MS, type RfqRound, type RfqTerms } from "@/lib/rfq-browser";
import { HISTORY_KEY, WORKERS_KEY, PROBES_KEY, ROUTES_KEY, authorizedRouteRetry, loadHistory, loadRoutes, nextDispatch, orderWorkers, recordObservation, workerStats, routeObservations, type Observation, type Route, type RoutingMode } from "@/lib/worker-routing";
import { compatibleWorker } from "@/lib/worker-manifest";
import { Btn, Section, inputCls } from "../ui";
export function WorkerRouter({senderId,terms,onRound}: {senderId:string;terms:RfqTerms;onRound:(round:RfqRound)=>void}) {
  const hax=useHax(), [workers,setWorkers]=useState<Manifest[]>([]), [paste,setPaste]=useState(""), [note,setNote]=useState(""), [mode,setMode]=useState<RoutingMode>("fastest");
  const [routes,setRoutes]=useState<Route[]>([]),[history,setHistory]=useState<Observation[]>([]),[probes,setProbes]=useState<Probe[]>([]),[active,setActive]=useState(false),[now,setNow]=useState(Date.now);
  const busy=useRef(false), mounted=useRef(true), enabled=useRef(false), routeRef=useRef(routes), historyRef=useRef(history);
  const requester=useRef({id:senderId,epoch:0}), activeRequester=useRef(""), onRoundRef=useRef(onRound);
  if(requester.current.id!==senderId)requester.current={id:senderId,epoch:requester.current.epoch+1};
  onRoundRef.current=onRound;
  routeRef.current=routes; historyRef.current=history; enabled.current=active&&activeRequester.current===senderId;
  const contextCurrent=(id:string,epoch:number,routing=false)=>mounted.current&&requester.current.id===id&&requester.current.epoch===epoch&&(!routing||enabled.current);
  useEffect(()=>{enabled.current=false;activeRequester.current="";setActive(false);setNote("Requester changed. Routing paused; explicitly resume for this sender.");},[senderId]);
  function approvals():Manifest[]{const saved=JSON.parse(localStorage.getItem(WORKERS_KEY)||"[]");return Array.isArray(saved)?saved:[];}
  function requireProbe(q:Probe,id:string,epoch:number) {
    const sender=localIdentity(id), approved=approvals().find(m=>m.card.id===q.manifest.card.id&&m.signature===q.manifest.signature);
    if(!contextCurrent(id,epoch)||!sender||!validProbe(q)||q.request.from!==id||q.request.fromSig!==sender.sig||q.request.exp<=Date.now()||!approved)throw Error("Saved probe expired, approval removed or requester changed. Start a new probe.");
    verifyManifest(approved);return q.request;
  }
  function boundEvaluation(route:Route,id:string) {
    const snap=getSnap();return evaluateRound(route.round,{sender:localIdentity(id),sent:snap.sent,relayRecords:Object.values(snap.relay?.state.records??{}),now:Date.now()});
  }
  useEffect(()=>{
    mounted.current=true;
    try { const w=JSON.parse(localStorage.getItem(WORKERS_KEY)||"[]");setWorkers(Array.isArray(w)?w.filter(m=>{try{verifyManifest(m);return true;}catch{return false;}}).slice(0,100):[]);
      setRoutes(loadRoutes(localStorage));setHistory(loadHistory(localStorage));
      const p=JSON.parse(localStorage.getItem(PROBES_KEY)||"[]");setProbes(Array.isArray(p)?p.filter(validProbe).slice(-100):[]);
    }catch{setNote("Unreadable local worker state was ignored. Reapprove manifests before routing.");}
    const t=setInterval(()=>setNow(Date.now()),1000);return()=>{mounted.current=false;enabled.current=false;clearInterval(t);};
  },[]);
  function saveRoutes(next:Route[]){localStorage.setItem(ROUTES_KEY,JSON.stringify(next.slice(-20)));routeRef.current=next;setRoutes(next);}
  function saveHistory(next:Observation[]){localStorage.setItem(HISTORY_KEY,JSON.stringify(next.slice(-200)));historyRef.current=next;setHistory(next);}
  const records=Object.values(hax.relay?.state.records??{});
  async function progress() {
    if(busy.current||!mounted.current||!enabled.current)return;
    busy.current=true;
    const {id,epoch}=requester.current;
    try {
      for(const route of routeRef.current.filter(r=>r.round.senderId===id&&!r.cancelled)) {
        if(!contextCurrent(id,epoch,true))return;
        const sender=localIdentity(id);if(!sender)throw Error("Origin sender key is not on this device.");
        const sync=await syncHostedInbox(sender);
        if(!contextCurrent(id,epoch,true))return;
        if(!sync.ok)throw Error("Worker inbox unavailable. Routing paused; refresh/resume to retry saved requests.");
        const currentRoute=loadRoutes(localStorage).find(r=>r.round.id===route.round.id&&r.round.senderId===id);
        if(!currentRoute||currentRoute.cancelled)continue;
        const evaluation=boundEvaluation(currentRoute,id);
        if(evaluation.peers.some(p=>p.state==="unbound")) {
          saveRoutes(routeRef.current.map(r=>r.round.id===route.round.id?{...r,cancelled:true}:r));
          setNote("Route stopped: verified original sent RFQ binding is missing or changed.");continue;
        }
        let hist=loadHistory(localStorage);
        for(const row of routeObservations(currentRoute,evaluation))hist=recordObservation(hist,row);
        saveHistory(hist);
        const d=nextDispatch(currentRoute,evaluation);if(!d)continue;
        const worker=currentRoute.workers[d.index]!, leg=currentRoute.round.peers[d.index]!;
        const approved=approvals().find(w=>w.card.id===worker.card.id&&w.signature===worker.signature);
        if(!approved||!compatibleWorker(approved,currentRoute.round.terms)){saveRoutes(routeRef.current.map(r=>r.round.id===route.round.id?{...r,cancelled:true}:r));setNote("Route stopped: approved compatible manifest expired or was removed.");continue;}
        if(!contextCurrent(id,epoch,true))return;
        const at=Date.now(), next={...currentRoute,attempts:[...currentRoute.attempts,{requestId:leg.requestId,at,reason:d.reason}]};
        saveRoutes(routeRef.current.map(r=>r.round.id===route.round.id?next:r));
        saveHistory(recordObservation(historyRef.current,{requester:id,worker:leg.peerId,requestId:leg.requestId,attemptedAt:at,outcome:"attempt"}));
        if(!contextCurrent(id,epoch,true))return;
        const res=await putMailboxEnvelope(leg.envelope!);
        const round={...next.round,peers:next.round.peers.map(p=>p.requestId===leg.requestId?{...p,deliveryStatus:(res.ok?res.result==="accepted"?"queued":"duplicate":"failed") as typeof p.deliveryStatus}:p)};
        if(!contextCurrent(id,epoch,true))return;
        saveRoutes(routeRef.current.map(r=>r.round.id===route.round.id?{...r,round}:r));onRoundRef.current(round);
        setNote(res.ok?`Contacted ${worker.card.name}: ${d.reason}. Receipt is not proof of availability.`:"Delivery failed; saved bytes retained. Resume/retry does not create a new request.");
      }
    }catch {if(contextCurrent(id,epoch)){enabled.current=false;setNote("Worker inbox or routing unavailable. Routing paused; refresh/resume to retry saved requests.");setActive(false);}}finally{busy.current=false;}
  }
  useEffect(()=>{if(!active||!enabled.current)return;void progress();const t=setInterval(()=>void progress(),3000);return()=>clearInterval(t);},[active,workers,senderId]);
  async function refreshInbox(){const {id,epoch}=requester.current;try{const sender=localIdentity(id);if(!sender)throw Error("Select a local sender.");const r=await syncHostedInbox(sender);if(!contextCurrent(id,epoch))return;setNow(Date.now());setNote(r.ok?"Worker inbox refreshed.":"Worker inbox unavailable. Retry refresh; saved requests are retained.");}catch{if(contextCurrent(id,epoch))setNote("Worker inbox unavailable. Retry refresh; saved requests are retained.");}}
  async function retryRoute(routeId:string){const {id,epoch}=requester.current;try{
    const route=loadRoutes(localStorage).find(r=>r.round.id===routeId&&r.round.senderId===id);if(!route)throw Error("Requester changed or saved route missing.");
    for(const a of route.attempts){
      if(!contextCurrent(id,epoch))throw Error("Requester changed. Retry stopped.");
      const current=loadRoutes(localStorage).find(r=>r.round.id===routeId&&r.round.senderId===id);if(!current)throw Error("Saved route missing.");
      if(boundEvaluation(current,id).peers.some(p=>p.state==="unbound"))throw Error("Verified original sent RFQ binding missing or changed.");
      const env=authorizedRouteRetry(current,a.requestId,approvals());
      if(!contextCurrent(id,epoch))return;
      const res=await putMailboxEnvelope(env);if(!res.ok)throw Error("Saved request delivery unavailable. Retry later.");
    }
    if(contextCurrent(id,epoch))setNote("Retried identical saved ciphertext only.");
  }catch(e){if(contextCurrent(id,epoch))setNote(e instanceof Error?e.message:"Retry unavailable; saved ciphertext retained.");}}
  useEffect(()=>{
    let next=loadHistory(localStorage);
    for(const p of probes.filter(p=>p.request.from===senderId)){const sender=localIdentity(senderId);if(!sender)continue;const health=evaluateProbe(p,sender,records,now);
      next=recordObservation(next,{requester:p.request.from,worker:p.manifest.card.id,requestId:p.request.id,attemptedAt:p.dispatchedAt??p.request.ts,outcome:health.state==="responsive recently"?"reply":health.state==="timed out"?"timeout":"attempt",...(health.observedAt!==undefined?{observedAt:health.observedAt,...(health.latencyMs!==undefined?{latencyMs:health.latencyMs}:{})}:{})});}
    saveHistory(next);
  },[now,hax.tick,probes,senderId]);
  async function start() {
    try {
      const targets=orderWorkers(approvals(),terms,loadHistory(localStorage),senderId,mode);if(!targets.length)throw Error("No approved compatible quote workers.");
      const peers=targets.map(m=>{addContact(m.card);const {env}=sendSealed(senderId,m.card.id,{kind:"rfq",terms},RFQ_REQUEST_TTL_MS);return {peerId:m.card.id,peerName:m.card.name,peerSig:m.card.sig,requestId:env.id,requestExp:env.exp,sentAt:env.ts,deliveryStatus:"pending" as const,envelope:env};});
      const round:RfqRound={routeOwned:true,id:peers[0]!.requestId,createdAt:Date.now(),senderId,terms,peers};
      saveRoutes([...routeRef.current,{version:1,round,workers:targets,mode,timeoutMs:15000,attempts:[],cancelled:false}]);onRoundRef.current(round);activeRequester.current=senderId;setActive(true);setNote("Route saved. Terms are revealed to each approved worker contacted, up to three.");
    }catch(e){setNote(e instanceof Error?e.message:"Could not start route.");}
  }
  async function probe(m:Manifest) {
    const {id,epoch}=requester.current;
    try {const approved=approvals().find(w=>w.card.id===m.card.id&&w.signature===m.signature);if(!approved)throw Error("Current approved manifest required.");verifyManifest(approved);if(!contextCurrent(id,epoch))return;addContact(m.card);const {env}=sendSealed(id,m.card.id,healthRequest(),60000);const q={manifest:m,request:env,dispatchedAt:Date.now()},next=[...probes,q].slice(-100);localStorage.setItem(PROBES_KEY,JSON.stringify(next));setProbes(next);saveHistory(recordObservation(loadHistory(localStorage),{requester:id,worker:m.card.id,requestId:env.id,attemptedAt:q.dispatchedAt,outcome:"attempt"}));const res=await putMailboxEnvelope(requireProbe(q,id,epoch));if(contextCurrent(id,epoch))setNote(res.ok?"Encrypted probe saved and queued. Refresh to verify its reply.":"Probe delivery unavailable. Saved bytes retained for retry.");}catch(e){if(contextCurrent(id,epoch))setNote(e instanceof Error?e.message:"Probe failed.");}
  }
  async function retryProbe(q:Probe){const {id,epoch}=requester.current;try{const res=await putMailboxEnvelope(requireProbe(q,id,epoch));if(contextCurrent(id,epoch))setNote(res.ok?"Retried identical saved probe ciphertext.":"Probe delivery unavailable. Retry saved bytes later.");}catch(e){if(contextCurrent(id,epoch))setNote(e instanceof Error?e.message:"Probe retry rejected.");}}
  return <Section title="Approved worker routing">
    <p className="text-hax-bone-dim">Import a signed worker manifest, compare its fingerprint through a trusted channel, then explicitly approve. No discovery is auto-trusted. Quotes are indicative; routing never executes swaps.</p>
    <textarea aria-label="Worker manifest" className={inputCls} rows={2} value={paste} onChange={e=>setPaste(e.target.value)} placeholder="Paste signed HAX-WORKER/1 manifest"/>
    <Btn onClick={()=>{try{const m=verifyManifest(JSON.parse(paste));addContact(m.card);const next=[...workers.filter(w=>w.card.id!==m.card.id),m].slice(-100);localStorage.setItem(WORKERS_KEY,JSON.stringify(next));setWorkers(next);setPaste("");setNote(`Explicitly approved ${m.card.id}.`);}catch(e){setNote(e instanceof Error?e.message:"Invalid manifest.");}}}>Approve imported manifest</Btn>
    {workers.map(m=>{const q=[...probes].reverse().find(p=>p.request.from===senderId&&p.manifest.card.id===m.card.id),sender=localIdentity(senderId),health=q&&sender?evaluateProbe(q,sender,records,now):{state:"unknown / unprobed"};const stats=workerStats(history,senderId,m.card.id);return <div key={m.card.id} className="bevel-in mt-1 p-1 text-[11px]"><b>{m.card.name} · {m.card.id}</b> · {m.capability} · {m.expiresAt<=now?"manifest expired":"approved"}<p>{health.state} (not guaranteed online) · attempts {stats.attempts}, valid replies {stats.replies}, declines {stats.declines}, timeouts {stats.timeouts} · recent latency {Number.isFinite(stats.latency)?`${Math.round(stats.latency)}ms`:"unobserved"} · last observation {stats.lastObservation?new Date(stats.lastObservation).toISOString():"none"}</p><Btn onClick={()=>void probe(m)}>Probe worker</Btn>{q&&<Btn onClick={()=>void retryProbe(q)}>Retry saved probe</Btn>}<Btn onClick={()=>{const next=workers.filter(w=>w.card.id!==m.card.id);localStorage.setItem(WORKERS_KEY,JSON.stringify(next));setWorkers(next);}}>Remove approval</Btn></div>;})}
    <select aria-label="Worker routing mode" className={inputCls} value={mode} onChange={e=>setMode(e.target.value as RoutingMode)}><option value="fastest">Fastest · observed reply latency</option><option value="reliable">Reliable · locally observed reply ratio</option></select>
    <p className="text-[11px] text-hax-bone-dim">Unobserved workers sort by fingerprint. Default fallback 15s, maximum 3 distinct quote workers. History is local to this requester, not global reputation.</p>
    <Btn onClick={()=>void start()}>Route private quote</Btn><Btn onClick={()=>{activeRequester.current=senderId;enabled.current=!active;setActive(!active);}}>{active?"Pause routing":"Refresh / resume routing"}</Btn><Btn onClick={()=>void refreshInbox()}>Refresh worker inbox</Btn>
    {routes.filter(r=>r.round.senderId===senderId).map(r=><div key={r.round.id} className="bevel-in mt-1 p-1 text-[11px]"><b>Route {r.round.id.slice(0,8)} · {r.cancelled?"cancelled":active?"active":"paused — explicit resume required"}</b>{r.attempts.map(a=><p key={a.requestId}>{r.round.peers.find(p=>p.requestId===a.requestId)?.peerName} · {a.requestId.slice(0,8)} · {a.reason}</p>)}<Btn onClick={()=>{saveRoutes(routeRef.current.map(x=>x.round.id===r.round.id?{...x,cancelled:true}:x));}}>Cancel new dispatch</Btn><Btn onClick={()=>{onRoundRef.current(r.round);}}>Recover round</Btn><Btn onClick={()=>void retryRoute(r.round.id)}>Retry saved attempts</Btn></div>)}
    {note&&<p role="status" className="text-hax-lavender">{note}</p>}
  </Section>;
}
