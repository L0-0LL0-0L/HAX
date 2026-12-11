// Shared browser/Node text-JSON protocol; no public health endpoint.
export const workerHealthRequest = () => ({ kind: "text" as const, body: JSON.stringify({kind:"worker_health_request_v1"}) });
export function isWorkerHealthRequest(body: string): boolean {try {const p=JSON.parse(body);return p.kind==="worker_health_request_v1"&&Object.keys(p).length===1;}catch{return false;}}
export type WorkerHealth = {kind:"worker_health_v1";queryId:string;capability:"quote"|"paper";observedAt:number};
export function parseWorkerHealth(body:string):WorkerHealth|null {try{const p=JSON.parse(body);return p.kind==="worker_health_v1"&&/^[a-f0-9]{32}$/.test(p.queryId)&&["quote","paper"].includes(p.capability)&&Number.isSafeInteger(p.observedAt)?p:null;}catch{return null;}}
