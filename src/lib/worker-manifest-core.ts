// Shared browser/SDK signature verifier. Callers provide their signed-card and RFQ limit validators.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
export type WorkerCard = {v:2;name:string;id:string;sig:string;kem:string;issued:number;cardSig:string};
export type WorkerMarket = {pool:string;inputMint:string;outputMint:string;mode:"exact_in"|"exact_out";maxAmountAtoms:string;maxSlippageBps:number};
export type WorkerManifest = {version:1;card:WorkerCard;capability:"quote"|"paper";markets:WorkerMarket[];issuedAt:number;expiresAt:number;signature:string};
const decode=(s:string)=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
export const manifestDigest=(m:Omit<WorkerManifest,"signature">)=>sha256(new TextEncoder().encode(JSON.stringify(["HAX-WORKER/1",m.card.id,m.card.cardSig,m.capability,m.markets.map(r=>[r.pool,r.inputMint,r.outputMint,r.mode,r.maxAmountAtoms,r.maxSlippageBps]),m.issuedAt,m.expiresAt])));
export function verifyWorkerManifest(raw:unknown,card:(c:WorkerCard)=>unknown,limits:(r:WorkerMarket)=>void,now=Date.now()):WorkerManifest {
  if(!raw||typeof raw!=="object")throw Error("Invalid worker manifest.");const m=raw as WorkerManifest;
  card(m.card);
  if(m.version!==1||!["quote","paper"].includes(m.capability)||!Array.isArray(m.markets)||!m.markets.length||m.markets.length>100||!Number.isSafeInteger(m.issuedAt)||!Number.isSafeInteger(m.expiresAt)||m.issuedAt>now+2000||m.expiresAt<=now||m.expiresAt<=m.issuedAt||m.expiresAt-m.issuedAt>7*86400000)throw Error("Invalid or expired worker manifest.");
  m.markets.forEach(limits);
  if(typeof m.signature!=="string"||!ed25519.verify(decode(m.signature),manifestDigest(m),decode(m.card.sig)))throw Error("Worker manifest signature mismatch.");return m;
}
