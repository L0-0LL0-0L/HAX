import type { Envelope, SignedCard } from "./node.js";
import type { HaxAgent } from "./node.js";
export { isWorkerHealthRequest as isHealthRequest } from "../src/lib/worker-wire.js";
// Call only after opening the request with a locally trusted signed card.
export function healthResponse(agent:HaxAgent,peer:SignedCard,request:Envelope,capability:"quote"|"paper") {
  const now=Date.now();if(request.exp<=now||request.exp-request.ts>60000)return null;
  return agent.sealUntil(peer,{kind:"text",body:JSON.stringify({kind:"worker_health_v1",queryId:request.id,capability,observedAt:now})},Math.min(request.exp,now+60000));
}
