import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { prepareTrade, broadcastTrade, getTradeStatus } from "@/lib/mainnet-trade.functions";
import { displayAtoms, parseAmount, SOL_MINT, TRADE_POOL, type TradePreview, type TradeSide } from "@/lib/mainnet-trade";
import { finishPending, loadPending, persistPending, signReviewedTrade, walletProvider, TRADE_HISTORY_KEY, type PendingTrade, type TradeWallet } from "@/lib/trade-wallet";
import { checkHandoffPreview, previewAcknowledgementKey, type QuoteHandoff } from "@/lib/quote-handoff";
import { Btn, Field, inputCls, Section } from "../ui";

export function TradeDesk({ handoff, validateHandoff, clearHandoff }: { handoff: QuoteHandoff | null; validateHandoff: (h: QuoteHandoff) => void; clearHandoff: () => void }) {
  const prepare = useServerFn(prepareTrade), broadcast = useServerFn(broadcastTrade), status = useServerFn(getTradeStatus);
  const [walletName,setWalletName] = useState<"Phantom"|"Solflare">("Solflare");
  const [wallet,setWallet] = useState<TradeWallet|null>(null), [owner,setOwner] = useState("");
  const [side,setSide] = useState<TradeSide>("SOL_TO_USDC"), [amount,setAmount] = useState(""), [slippage,setSlippage] = useState(50);
  const [preview,setPreview] = useState<TradePreview|null>(null), [pending,setPending] = useState<PendingTrade|null>(null);
  const [history,setHistory] = useState<PendingTrade[]>([]), [busy,setBusy] = useState(false), [message,setMessage] = useState("");
  const [storageBroken,setStorageBroken] = useState(false), [now,setNow] = useState(Date.now);
  const [ack,setAck] = useState("");
  const boundOwner=useRef("");
  const [accountChanged,setAccountChanged]=useState(false);
  const running = useRef(false), polling = useRef(false), revision = useRef(0);
  const invalidate = () => { revision.current++; setPreview(null); setAck(""); };
  const restore = () => {
    try { setPending(loadPending()); setHistory(JSON.parse(localStorage.getItem(TRADE_HISTORY_KEY)||"[]")); }
    catch(e) { setStorageBroken(true); setMessage(e instanceof Error ? e.message : "Trade history storage is unavailable."); }
  };
  const previousHandoff=useRef(handoff);
  useEffect(()=>{ if(previousHandoff.current!==handoff){invalidate();previousHandoff.current=handoff;} if(!handoff)return; try { if(loadPending())throw Error("Resolve your pending transaction before changing trade terms."); validateHandoff(handoff); boundOwner.current=owner;setAccountChanged(false); invalidate(); setSide(handoff.side);setAmount(displayAtoms(handoff.offer.terms.amountAtoms,handoff.side==="SOL_TO_USDC"?9:6));setSlippage(handoff.offer.terms.slippageBps); }catch(e){setMessage(e instanceof Error?e.message:"Source handoff rejected.");clearHandoff();} },[handoff]);
  useEffect(()=>{restore(); const timer=setInterval(()=>setNow(Date.now()),1000); window.addEventListener("storage",restore); return ()=>{clearInterval(timer);window.removeEventListener("storage",restore);};},[]);
  useEffect(()=>{
    if (!wallet) return;
    const changed=()=>{invalidate();const next=wallet.publicKey?.toBase58()||"";if(boundOwner.current&&next!==boundOwner.current)setAccountChanged(true);setOwner(next);};
    wallet.on?.("accountChanged",changed); wallet.on?.("disconnect",changed);
    return ()=>{wallet.removeListener?.("accountChanged",changed);wallet.removeListener?.("disconnect",changed);};
  },[wallet]);
  async function checkSaved(p:PendingTrade) {
    if(polling.current)return; polling.current=true;
    try {
      const result=await status({data:{signature:p.signature,lastValidBlockHeight:p.preview.lastValidBlockHeight}});
      const next={...p,state:result.state};
      if (["finalized","failed","expired"].includes(result.state)) {
        finishPending(next); restore();
        setMessage(result.state==="finalized" ? "Trade finalized on Solana mainnet." : result.error || "Transaction expired without a recorded confirmation. Review your wallet before a new trade.");
      } else if(loadPending()?.signature===p.signature) {persistPending(next);setPending(next);setMessage(result.state==="confirmed" ? "Confirmed. Waiting for finality." : "Submitted or delivery unknown. Checking the saved signature.");}
    } catch(e){setMessage(e instanceof Error?e.message:"Could not check confirmation. Saved signature retained.");}
    finally{polling.current=false;}
  }
  useEffect(()=>{
    if(!pending)return; const t=setInterval(()=>void checkSaved(pending),5000); void checkSaved(pending); return ()=>clearInterval(t);
  },[pending?.signature]);
  async function work(fn:()=>Promise<void>) {
    if(running.current)return; running.current=true;setBusy(true);setMessage("");
    try{await fn();}catch(e){setMessage(e instanceof Error?e.message:"Trade operation failed.");}finally{running.current=false;setBusy(false);}
  }
  async function send(p:PendingTrade) {
    await broadcast({data:{owner:p.preview.owner,side:p.preview.side,amountAtoms:p.preview.amountAtoms,slippageBps:p.preview.slippageBps,minOutAtoms:p.preview.minOutAtoms,signedTransaction:p.signedTransaction}});
    setMessage("Submitted to mainnet. Waiting for confirmation.");
  }
  const from=side==="SOL_TO_USDC"?"SOL":"USDC", to=side==="SOL_TO_USDC"?"USDC":"SOL";
  const blocked=busy||!!pending||storageBroken;
  const referenceExpired=!!handoff&&(now>=handoff.expiresAt||accountChanged);
  const deteriorated=!!handoff&&!!preview&&BigInt(preview.minOutAtoms)<BigInt(handoff.offer.minOutAtoms!);
  const acknowledged=!!handoff&&!!preview&&ack===previewAcknowledgementKey(handoff,preview);
  return <Section title="Mainnet trading · wallet approval">
    <div className="space-y-2">
      <p>Trade SOL ↔ USDC through Meteora. Every swap requires your wallet approval. Agent messages can stay encrypted; submitted swaps and balances are public on Solana.</p>
      <p className="break-all text-[10px] text-hax-bone-dim">Mainnet pool · {TRADE_POOL}</p>
      <div className="flex flex-wrap gap-2">
        <select aria-label="Trading wallet" className={inputCls} value={walletName} disabled={busy||!!owner} onChange={e=>setWalletName(e.target.value as "Phantom"|"Solflare")}><option>Solflare</option><option>Phantom</option></select>
        {!owner?<Btn disabled={busy} onClick={()=>void work(async()=>{const w=walletProvider(walletName);await w.connect();setWallet(w);setOwner(w.publicKey?.toBase58()||"");invalidate();})}>Connect wallet</Btn>
          :<Btn disabled={busy} onClick={()=>void work(async()=>{await wallet?.disconnect();setOwner("");setWallet(null);invalidate();})}>Disconnect</Btn>}
      </div>
      {owner&&<p className="break-all text-[10px]">Wallet · {owner}</p>}
      {handoff&&<div className="bevel-in p-2 text-[11px]"><p>Private reference · requester {handoff.senderId} · worker {handoff.workerId} · request {handoff.requestId}</p><p>Worker minimum {handoff.offer.minOutAtoms} base units · {referenceExpired?"source expired — new offer required":`expires in ${Math.ceil((handoff.expiresAt-now)/1000)}s`}</p><Btn disabled={blocked} onClick={()=>{invalidate();clearHandoff();}}>Switch to independent manual trade</Btn></div>}
      <Field label="Direction"><select className={inputCls} value={side} disabled={blocked||!!handoff} onChange={e=>{setSide(e.target.value as TradeSide);setAmount("");invalidate();}}><option value="SOL_TO_USDC">Sell SOL for USDC</option><option value="USDC_TO_SOL">Buy SOL with USDC</option></select></Field>
      <Field label={`Spend ${from}`}><input className={inputCls} inputMode="decimal" placeholder={from==="SOL"?"Up to 1 SOL":"Up to 1,000 USDC"} value={amount} disabled={blocked||!!handoff} onChange={e=>{setAmount(e.target.value);invalidate();}}/></Field>
      <Field label="Slippage limit"><select className={inputCls} value={slippage} disabled={blocked||!!handoff} onChange={e=>{setSlippage(Number(e.target.value));invalidate();}}>{![10,50,100].includes(slippage)&&<option value={slippage}>{slippage} bps</option>}<option value={10}>0.1%</option><option value={50}>0.5%</option><option value={100}>1%</option></select></Field>
      <Btn disabled={blocked||!owner||!amount||referenceExpired} onClick={()=>void work(async()=>{
        if(loadPending()) {restore();throw Error("Resolve your pending transaction first.");}
        if(handoff){if(boundOwner.current&&boundOwner.current!==owner)throw Error("Wallet account changed. Select a new source offer.");boundOwner.current=owner;validateHandoff(handoff);}
        invalidate();const version=revision.current;
        const p=await prepare({data:{owner,side,amountAtoms:parseAmount(amount,from==="SOL"?9:6),slippageBps:slippage}});
        if(handoff){validateHandoff(handoff);checkHandoffPreview(handoff,p,previewAcknowledgementKey(handoff,p));}
        if(revision.current===version&&wallet?.publicKey?.toBase58()===p.owner)setPreview(p);
      })}>{busy?"Working…":"Preview & simulate"}</Btn>
      {preview&&<div className="bevel-in space-y-1 bg-hax-black p-2">
        <p className="text-hax-ok">Mainnet simulation passed</p>
        <p>Spend {displayAtoms(preview.amountAtoms,from==="SOL"?9:6)} {from}</p>
        <p>Estimated receive {displayAtoms(preview.estimatedOutAtoms,to==="SOL"?9:6)} {to}</p>
        <p><b>Minimum receive {displayAtoms(preview.minOutAtoms,to==="SOL"?9:6)} {to}</b></p>
        <p>Pool fee (included) {displayAtoms(preview.feeAtoms,preview.feeMint===SOL_MINT?9:6)} {preview.feeMint===SOL_MINT?"SOL":"USDC"} · impact {preview.priceImpactPct}%</p>
        <p>Network fee {displayAtoms(preview.networkFeeLamports,9)} SOL · account rent up to {displayAtoms(preview.rentLamports,9)} SOL</p>
        <p className="text-hax-bone-dim">Wrapped SOL account rent is returned when the swap closes it. A new USDC account retains its rent deposit. Quotes can change before execution.</p>
        <p>{now>=preview.expiresAt?"Quote expired — preview again.":`Review expires in ${Math.max(0,Math.ceil((preview.expiresAt-now)/1000))}s`}</p>
        {handoff&&<p>Worker reference min {handoff.offer.minOutAtoms} vs fresh executable min {preview.minOutAtoms} base units</p>}
        {deteriorated&&<label className="block text-hax-red"><input type="checkbox" checked={acknowledged} onChange={e=>setAck(e.target.checked&&handoff?previewAcknowledgementKey(handoff,preview):"")}/> I acknowledge the lower minimum for this exact preview.</label>}
        <Btn disabled={blocked||!wallet||now>=preview.expiresAt||referenceExpired||(deteriorated&&!acknowledged)} onClick={()=>void work(async()=>{
          if(!navigator.locks)throw Error("This browser cannot safely coordinate trade approvals. Use a current desktop browser.");
          await navigator.locks.request("hax-mainnet-sign",{ifAvailable:true},async lock=>{
            if(!lock)throw Error("A trade approval is already open in another tab.");
            if(loadPending()){restore();throw Error("Resolve your pending transaction first.");}
            const guard=()=>{if(previousHandoff.current!==handoff)throw Error("Quote requester or source changed. Prepare a new preview.");if(handoff){if(boundOwner.current!==wallet?.publicKey?.toBase58())throw Error("Wallet account changed. Select a new source offer.");validateHandoff(handoff);checkHandoffPreview(handoff,preview,ack);}};
            guard();
            const signed=await signReviewedTrade(wallet!,preview,guard);
            const saved=handoff?{...signed,provenance:handoff}:signed;
            persistPending(saved);setPending(saved);setPreview(null);
            await send(signed);
          });
        })}>Approve swap in wallet</Btn>
      </div>}
      {pending&&<div className="bevel-in space-y-1 p-2">
        <p>Saved transaction · {pending.state}</p><p className="break-all text-[10px]">{pending.signature}</p>
        <a className="text-hax-lavender underline" href={`https://solscan.io/tx/${pending.signature}`} target="_blank" rel="noreferrer">View on Solscan</a>
        <div className="flex flex-wrap gap-2"><Btn disabled={busy} onClick={()=>void checkSaved(pending)}>Check confirmation</Btn><Btn disabled={busy||pending.state==="confirmed"} onClick={()=>void work(()=>send(pending))}>Retry same signed transaction</Btn></div>
        <p className="text-hax-bone-dim">New trades stay locked until this signature is resolved. A retry sends the identical transaction.</p>
      </div>}
      {message&&<p role="status" className="text-hax-lavender">{message}</p>}
      {history.length>0&&<div><p>Recent trades on this device</p>{history.slice(0,5).map(h=><p key={h.signature}><a className="text-hax-lavender underline" target="_blank" rel="noreferrer" href={`https://solscan.io/tx/${h.signature}`}>{h.signature.slice(0,12)}…</a> · {h.state}</p>)}</div>}
    </div>
  </Section>;
}
