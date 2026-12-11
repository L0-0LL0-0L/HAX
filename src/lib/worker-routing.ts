import { verifyEnvelope } from "./hax-crypto";
import { compatibleWorker, verifyManifest, type Manifest } from "./worker-manifest";
import { validateRfqTerms, type RfqRound, type RoundEvaluation, type RfqTerms } from "./rfq-browser";
export type RoutingMode = "fastest" | "reliable";
export type Observation = { requester: string; worker: string; requestId: string; attemptedAt: number; outcome: "attempt" | "reply" | "decline" | "timeout"; observedAt?: number; latencyMs?: number };
export function recordObservation(history: Observation[], row: Observation): Observation[] {
  const prev=history.find(h=>h.requester===row.requester&&h.worker===row.worker&&h.requestId===row.requestId);
  const priority={attempt:0,timeout:1,decline:2,reply:3};
  if(prev&&priority[prev.outcome]>=priority[row.outcome])return history;
  return [...history.filter(h => !(h.requester===row.requester && h.worker===row.worker && h.requestId===row.requestId)), row].slice(-200);
}
export function workerStats(history: Observation[], requester: string, worker: string) {
  const rows = history.filter(h => h.requester===requester && h.worker===worker);
  const replies = rows.filter(h=>h.outcome==="reply");
  const samples=replies.filter(h=>h.latencyMs!==undefined).slice(-10);
  return { attempts: rows.length, replies: replies.length, declines: rows.filter(h=>h.outcome==="decline").length, timeouts: rows.filter(h=>h.outcome==="timeout").length,
    latency: samples.length?samples.reduce((n,h)=>n+h.latencyMs!,0)/samples.length:Infinity, lastObservation: Math.max(0,...replies.map(h=>h.observedAt??0)) };
}
export function orderWorkers(workers: Manifest[], terms: RfqTerms, history: Observation[], requester: string, mode: RoutingMode, now=Date.now()): Manifest[] {
  return workers.filter(m=>compatibleWorker(m,terms,now)).sort((a,b)=>{
    const x=workerStats(history,requester,a.card.id), y=workerStats(history,requester,b.card.id);
    const observedX=x.replies>0, observedY=y.replies>0;
    if(observedX!==observedY)return observedX?-1:1;
    const d=mode==="fastest"?x.latency-y.latency:(y.replies/Math.max(1,y.attempts)-x.replies/Math.max(1,x.attempts));
    return d||a.card.id.localeCompare(b.card.id);
  }).slice(0,3);
}
export type Route = { version: 1; round: RfqRound; workers: Manifest[]; mode: RoutingMode; timeoutMs: number; attempts: Array<{ requestId: string; at: number; reason: string }>; cancelled: boolean };
export function validRoute(raw: unknown): raw is Route {
  try {
    const r=raw as Route;
    if(r.version!==1 || !["fastest","reliable"].includes(r.mode) || !Number.isInteger(r.timeoutMs) || r.timeoutMs<1000 || r.timeoutMs>60000 || typeof r.cancelled!=="boolean" || !Array.isArray(r.workers) || !Array.isArray(r.attempts) || r.workers.length<1 || r.workers.length>3 || r.attempts.length>r.workers.length || Object.keys(validateRfqTerms(r.round.terms)).length || r.round.peers.length!==r.workers.length || new Set(r.workers.map(m=>m.card.id)).size!==r.workers.length) return false;
    return r.round.peers.every((l,i)=> { const m=r.workers[i],e=l.envelope; if(m)verifyManifest(m,Math.min(Date.now(),m.expiresAt-1)); return !!m && !!e && verifyEnvelope(e) && e.id===l.requestId && e.from===r.round.senderId && e.to===m.card.id && l.peerId===m.card.id && l.peerSig===m.card.sig && l.requestExp===e.exp && l.sentAt===e.ts; }) && r.attempts.every((a,i)=>a.requestId===r.round.peers[i]?.requestId && Number.isSafeInteger(a.at) && typeof a.reason==="string");
  } catch {return false;}
}
// Pure progression: callers must persist the returned attempt BEFORE delivering its saved ciphertext.
export function nextDispatch(route: Route, evaluation: RoundEvaluation, now=Date.now()): { index: number; reason: string } | null {
  if(!validRoute(route)||route.cancelled || evaluation.expired || evaluation.peers.some(p=>p.state==="unbound"))return null;
  // A late reply from any contacted worker closes disclosure to additional workers.
  if(evaluation.peers.some(p=>p.state==="offered" && route.attempts.some(a=>a.requestId===p.leg.requestId)))return null;
  const i=route.attempts.length;
  if(i>=route.workers.length)return null;
  let reason="first eligible approved worker";
  if(i) {
    const last=route.attempts[i-1]!, result=evaluation.peers.find(p=>p.leg.requestId===last.requestId);
    if(result?.state==="offered")return null;
    if(result?.state==="declined")reason="explicit decline";
    else if(result?.state==="expired")reason="expired offer/request";
    else if(now-last.at>=route.timeoutMs)reason="response timeout";
    else return null;
  }
  return {index:i,reason};
}
export const ROUTES_KEY="hax.worker.routes.v1", WORKERS_KEY="hax.worker.approvals.v1", PROBES_KEY="hax.worker.probes.v1", HISTORY_KEY="hax.worker.history.v1";
export function loadRoutes(storage: Pick<Storage,"getItem">): Route[] {try { const r=JSON.parse(storage.getItem(ROUTES_KEY)||"[]");return Array.isArray(r)?r.filter(validRoute).slice(-20):[];}catch{return [];}}

export function loadHistory(storage:Pick<Storage,"getItem">):Observation[]{try{const rows=JSON.parse(storage.getItem(HISTORY_KEY)||"[]");return Array.isArray(rows)?rows.filter(r=>r&&typeof r.requester==="string"&&typeof r.worker==="string"&&typeof r.requestId==="string"&&Number.isSafeInteger(r.attemptedAt)&&["attempt","reply","decline","timeout"].includes(r.outcome)&&(r.latencyMs===undefined||Number.isFinite(r.latencyMs)&&r.latencyMs>=0)&&(r.observedAt===undefined||Number.isSafeInteger(r.observedAt))).slice(-200):[];}catch{return [];}}

export function authorizedRouteRetry(route:Route,requestId:string,approvals:Manifest[],now=Date.now()) {
  if(!validRoute(route)||route.cancelled||!route.attempts.some(a=>a.requestId===requestId))throw Error("Only attempted, uncancelled route legs can be retried.");
  const i=route.round.peers.findIndex(p=>p.requestId===requestId),leg=route.round.peers[i],saved=route.workers[i],approved=approvals.find(m=>m.card.id===leg?.peerId&&m.signature===saved?.signature);
  if(!leg?.envelope||leg.envelope.exp<=now||!approved||!compatibleWorker(approved,route.round.terms,now))throw Error("Current approved compatible worker manifest required for retry.");
  return leg.envelope;
}

// RTT uses local receipt time and the actual dispatch of this leg, never a market snapshot.
export function routeObservations(route: Route, evaluation: RoundEvaluation, now=Date.now()): Observation[] {
  return route.attempts.flatMap(a=>{
    const p=evaluation.peers.find(p=>p.leg.requestId===a.requestId);
    if(!p || p.state==="unbound")return [];
    const outcome=p.state==="offered"?"reply":p.state==="declined"?"decline":now-a.at>=route.timeoutMs?"timeout":"attempt";
    return [{requester:route.round.senderId,worker:p.leg.peerId,requestId:a.requestId,attemptedAt:a.at,outcome,
      ...(p.offer&&p.state==="offered"?{observedAt:p.offer.observedAt}:{}),
      ...((outcome==="reply"||outcome==="decline")&&p.responseAt!==undefined?{latencyMs:Math.max(0,p.responseAt-a.at)}:{})}];
  });
}
