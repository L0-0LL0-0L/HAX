import { SOL_MINT, USDC_MINT, TRADE_POOL, type TradePreview, type TradeSide } from "./mainnet-trade";
import { evaluateRound, type RfqRound, type RfqOfferPayload } from "./rfq-browser";
export type QuoteHandoff = { senderId: string; workerId: string; workerSig: string; requestId: string; roundId: string; offer: RfqOfferPayload; expiresAt: number; side: TradeSide };
export function selectHandoff(round: RfqRound, ctx: Parameters<typeof evaluateRound>[1], requestId: string, requester: string): QuoteHandoff {
  if(requester!==round.senderId || !ctx.sender || ctx.sender.id!==requester)throw Error("Quote requester changed. Select a new offer.");
  const selected=evaluateRound(round,ctx).ranked.find(r=>r.leg.requestId===requestId);
  if(!selected)throw Error("Source offer is expired or no longer verified. Request a new offer.");
  const t=selected.offer.terms;
  if(t.mode!=="exact_in" || t.pool!==TRADE_POOL)throw Error("Handoff requires exact-in on the supported SOL/USDC pool.");
  const side=t.inputMint===SOL_MINT&&t.outputMint===USDC_MINT?"SOL_TO_USDC":t.inputMint===USDC_MINT&&t.outputMint===SOL_MINT?"USDC_TO_SOL":null;
  if(!side)throw Error("Unsupported handoff mint pair.");
  if(BigInt(t.amountAtoms)>1000000000n || t.slippageBps<1 || t.slippageBps>100)throw Error("Source offer exceeds mainnet size or slippage limits.");
  return {senderId:requester,workerId:selected.leg.peerId,workerSig:selected.leg.peerSig,requestId,roundId:round.id,offer:selected.offer,expiresAt:(ctx.now??Date.now())+selected.expiresInMs,side};
}
export function sameHandoff(a: QuoteHandoff,b: QuoteHandoff) {return a.senderId===b.senderId&&a.workerId===b.workerId&&a.workerSig===b.workerSig&&a.requestId===b.requestId&&a.roundId===b.roundId&&a.expiresAt===b.expiresAt&&JSON.stringify(a.offer)===JSON.stringify(b.offer);}
export function previewAcknowledgementKey(h: QuoteHandoff,p: TradePreview): string {return JSON.stringify([h.senderId,h.workerId,h.requestId,h.offer,p]);}
export function checkHandoffPreview(h: QuoteHandoff,p: TradePreview,ack: string,now=Date.now()): void {
  if(now>=h.expiresAt)throw Error("Source offer expired. Request a new offer or switch to independent manual trade.");
  const t=h.offer.terms;
  if(p.side!==h.side||p.pool!==t.pool||p.amountAtoms!==t.amountAtoms||p.slippageBps!==t.slippageBps)throw Error("Preview terms changed from the selected offer.");
  if(BigInt(p.minOutAtoms)<BigInt(h.offer.minOutAtoms!)&&ack!==previewAcknowledgementKey(h,p))throw Error("Acknowledge the lower executable minimum for this exact preview before wallet approval.");
}
