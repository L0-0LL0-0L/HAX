// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { Buffer } from "buffer";
import { Keypair, PublicKey, Transaction, VersionedTransaction, TransactionInstruction, ComputeBudgetProgram, SystemProgram, type Connection } from "@solana/web3.js";
import { associatedAddress, checkedTrade, decodeTransaction, DLMM_PROGRAM, MAINNET_GENESIS, parseAmount, displayAtoms, SOL_MINT, TOKEN_PROGRAM, TRADE_POOL, USDC_MINT, validateTradeTransaction, type TradePreview } from "../lib/mainnet-trade";
import { signReviewedTrade, type TradeWallet } from "../lib/trade-wallet";
import { WalletSignError } from "../lib/wallet-signed";
import { ed25519 } from "@noble/curves/ed25519.js";
import { broadcastMainnetTrade, mainnetTradeStatus } from "../lib/mainnet-trade.server";

function fixture() {
  const key=Keypair.generate(), owner=key.publicKey;
  const sol=associatedAddress(owner,SOL_MINT), usdc=associatedAddress(owner,USDC_MINT);
  const terms={owner:owner.toBase58(),side:"SOL_TO_USDC" as const,amountAtoms:"10000000",slippageBps:50,minOutAtoms:"500000"};
  const program=new PublicKey(DLMM_PROGRAM);
  const keys=[new PublicKey(TRADE_POOL),program,Keypair.generate().publicKey,Keypair.generate().publicKey,sol,usdc,new PublicKey(SOL_MINT),new PublicKey(USDC_MINT),Keypair.generate().publicKey,program,owner,new PublicKey(TOKEN_PROGRAM),new PublicKey(TOKEN_PROGRAM),new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),Keypair.generate().publicKey,program,Keypair.generate().publicKey];
  const data=Buffer.alloc(32);Buffer.from([65,75,63,76,235,91,91,136]).copy(data);data.writeBigUInt64LE(10000000n,8);data.writeBigUInt64LE(500000n,16);Buffer.from([2,0,0,0,0,0,1,0]).copy(data,24);
  const tx=new Transaction({feePayer:owner,blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:123});
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({units:400000}),ComputeBudgetProgram.setComputeUnitPrice({microLamports:10000}),
    SystemProgram.transfer({fromPubkey:owner,toPubkey:sol,lamports:10000000}),
    new TransactionInstruction({programId:new PublicKey(TOKEN_PROGRAM),keys:[{pubkey:sol,isSigner:false,isWritable:true}],data:Buffer.from([17])}),
    new TransactionInstruction({programId:program,keys:keys.map((pubkey,i)=>({pubkey,isSigner:i===10,isWritable:![6,7,10,11,12,13,14,15].includes(i)})),data}),
    new TransactionInstruction({programId:new PublicKey(TOKEN_PROGRAM),keys:[{pubkey:sol,isSigner:false,isWritable:true},{pubkey:owner,isSigner:false,isWritable:true},{pubkey:owner,isSigner:true,isWritable:false}],data:Buffer.from([9])}));
  const preview:TradePreview={...terms,transaction:tx.serialize({requireAllSignatures:false,verifySignatures:false}).toString("base64"),estimatedOutAtoms:"550000",feeAtoms:"100",feeMint:SOL_MINT,priceImpactPct:"0.1",networkFeeLamports:9000,rentLamports:0,balanceLamports:100000000,expiresAt:Date.now()+45000,lastValidBlockHeight:123,pool:TRADE_POOL};
  return {key,tx,terms,preview};
}
describe("funded trade boundaries",()=>{
  it("uses exact base units and enforces release limits",()=>{
    expect(parseAmount("0.000000001",9)).toBe("1");expect(parseAmount("1000",6)).toBe("1000000000");expect(displayAtoms("12000000",6)).toBe("12");
    for(const bad of ["0","-1","1e3","0.0000000001"])expect(()=>parseAmount(bad,9)).toThrow();
    const {terms}=fixture();expect(()=>checkedTrade({...terms,amountAtoms:"1000000001"})).toThrow();expect(()=>checkedTrade({...terms,slippageBps:101})).toThrow();
  });
  it("rejects changed minimum, destination, extra transfers, signers and excessive fees",()=>{
    const {tx,terms}=fixture();expect(()=>validateTradeTransaction(tx,terms)).not.toThrow();
    expect(()=>validateTradeTransaction(tx,{...terms,minOutAtoms:"1"})).toThrow();
    const reset=()=>decodeTransaction(tx.serialize({requireAllSignatures:false,verifySignatures:false}).toString("base64"));
    const destination=reset();destination.instructions[4]!.keys[5]!.pubkey=Keypair.generate().publicKey;expect(()=>validateTradeTransaction(destination,terms)).toThrow();
    const extra=reset();extra.add(SystemProgram.transfer({fromPubkey:new PublicKey(terms.owner),toPubkey:Keypair.generate().publicKey,lamports:1}));expect(()=>validateTradeTransaction(extra,terms)).toThrow();
    const fee=reset();fee.instructions[1]=ComputeBudgetProgram.setComputeUnitPrice({microLamports:10001});expect(()=>validateTradeTransaction(fee,terms)).toThrow();
    const signer=reset();signer.instructions[4]!.keys[16]!.isSigner=true;expect(()=>validateTradeTransaction(signer,terms)).toThrow();
  });
  it("requires a fresh review and unchanged wallet message",async()=>{
    const {key,preview}=fixture();const sign=vi.fn(async(v:VersionedTransaction)=>{const tx=Transaction.from(v.serialize());tx.partialSign(key);return tx;});
    const wallet={publicKey:key.publicKey,signTransaction:sign} as unknown as TradeWallet;
    await expect(signReviewedTrade(wallet,{...preview,expiresAt:Date.now()-1})).rejects.toThrow("expired");expect(sign).not.toHaveBeenCalled();
    const p=await signReviewedTrade(wallet,preview);expect(p.signature.length).toBeGreaterThan(80);expect(decodeTransaction(p.signedTransaction).verifySignatures()).toBe(true);
    wallet.signTransaction=async(v)=>{const tx=Transaction.from((v as VersionedTransaction).serialize());tx.instructions[4]!.data.writeBigUInt64LE(1n,16);tx.partialSign(key);return tx;};
    await expect(signReviewedTrade(wallet,preview)).rejects.toThrow("differs from the one reviewed");
  });
  it("accepts cross-library Uint8Array returns but only the exact reviewed message and owner signature",async()=>{
    const {key,preview}=fixture();
    const foreign=(tx:Transaction)=>({signature:null,serializeMessage:()=>Uint8Array.from(tx.serializeMessage()),serialize:()=>Uint8Array.from(tx.serialize())});
    const wallet=(signTransaction:(tx:Transaction)=>unknown)=>({publicKey:key.publicKey,signTransaction:async(v:VersionedTransaction)=>signTransaction(Transaction.from(v.serialize()))}) as unknown as TradeWallet;
    const code=async(p:Promise<unknown>)=>{try{await p;}catch(e){return e instanceof WalletSignError?e.code:`other: ${String(e)}`;}return "accepted";};
    const reference=decodeTransaction(preview.transaction);reference.partialSign(key);
    const p=await signReviewedTrade(wallet(tx=>{tx.partialSign(key);return foreign(tx);}),preview);
    expect(p.signedTransaction).toBe(reference.serialize().toString("base64"));
    expect(decodeTransaction(p.signedTransaction).verifySignatures()).toBe(true);
    const resign=(change:(tx:Transaction)=>void)=>wallet(tx=>{change(tx);tx.signatures=[];tx.sign(key);return foreign(tx);});
    expect(await code(signReviewedTrade(resign(tx=>{tx.recentBlockhash=Keypair.generate().publicKey.toBase58();}),preview))).toBe("message_changed");
    expect(await code(signReviewedTrade(resign(tx=>{tx.instructions[1]=ComputeBudgetProgram.setComputeUnitPrice({microLamports:1});}),preview))).toBe("message_changed");
    expect(await code(signReviewedTrade(resign(tx=>{tx.instructions[4]!.data.writeBigUInt64LE(1n,16);}),preview))).toBe("message_changed");
    const message=reference.serializeMessage(),other=Keypair.generate();
    expect(await code(signReviewedTrade(wallet(tx=>tx),preview))).toBe("invalid_signature");
    expect(await code(signReviewedTrade(wallet(()=>Uint8Array.from([1,...new Uint8Array(64),...message])),preview))).toBe("invalid_signature");
    expect(await code(signReviewedTrade(wallet(()=>Uint8Array.from([1,...ed25519.sign(message,other.secretKey.slice(0,32)),...message])),preview))).toBe("invalid_signature");
    let checks=0;await expect(signReviewedTrade(wallet(tx=>{tx.partialSign(key);return foreign(tx);}),preview,()=>{if(++checks===2)throw Error("source changed during approval");})).rejects.toThrow("source changed");
  });
  it("gives the wallet the reviewed legacy message frozen in a versioned wrapper and rejects a re-signed changed blockhash",async()=>{
    const {key,preview}=fixture();vi.spyOn(console,"warn").mockImplementation(()=>{});
    const reference=decodeTransaction(preview.transaction),reviewed=reference.serializeMessage();reference.partialSign(key);
    const wallet=(sign:(v:VersionedTransaction)=>unknown)=>({publicKey:key.publicKey,signTransaction:async(v:VersionedTransaction)=>sign(v)}) as unknown as TradeWallet;
    const p=await signReviewedTrade(wallet(v=>{expect(v).toBeInstanceOf(VersionedTransaction);expect(v.version).toBe("legacy");expect(Buffer.from(v.message.serialize()).equals(reviewed)).toBe(true);v.sign([key]);return v;}),preview);
    expect(p.signedTransaction).toBe(reference.serialize().toString("base64"));
    const changed=await signReviewedTrade(wallet(v=>{const tx=Transaction.from(v.serialize());tx.recentBlockhash=Keypair.generate().publicKey.toBase58();const out=new VersionedTransaction(tx.compileMessage());out.sign([key]);return out;}),preview).catch(e=>e);
    expect(changed).toBeInstanceOf(WalletSignError);expect(changed.code).toBe("message_changed");expect([...changed.reasons]).toEqual(["blockhash"]);
    vi.restoreAllMocks();
  });
  it("rechecks local provenance before wallet approval and after it without broadcasting",async()=>{
    const {key,preview}=fixture(),sign=vi.fn(async(v:VersionedTransaction)=>{const tx=Transaction.from(v.serialize());tx.partialSign(key);return tx;}),wallet={publicKey:key.publicKey,signTransaction:sign} as unknown as TradeWallet;
    await expect(signReviewedTrade(wallet,preview,()=>{throw Error("source expired");})).rejects.toThrow("source expired");expect(sign).not.toHaveBeenCalled();
    let checks=0;await expect(signReviewedTrade(wallet,preview,()=>{if(++checks===2)throw Error("source changed during approval");})).rejects.toThrow("source changed");expect(checks).toBe(2);expect(sign).toHaveBeenCalledOnce();
  });
  it("supports USDC to SOL without an extra SOL transfer",()=>{
    const {tx,terms}=fixture();const owner=new PublicKey(terms.owner);
    tx.instructions.splice(2,2);
    tx.instructions[2]!.keys[4]!.pubkey=associatedAddress(owner,USDC_MINT);
    tx.instructions[2]!.keys[5]!.pubkey=associatedAddress(owner,SOL_MINT);
    const buy={...terms,side:"USDC_TO_SOL" as const};
    expect(()=>validateTradeTransaction(tx,buy)).not.toThrow();
    tx.add(SystemProgram.transfer({fromPubkey:owner,toPubkey:associatedAddress(owner,SOL_MINT),lamports:10000000}));
    expect(()=>validateTradeTransaction(tx,buy)).toThrow();
  });
  it("never broadcasts unsigned transactions and retries identical signed bytes",async()=>{
    const {tx,key,terms,preview}=fixture();const sent:string[]=[];
    const connection={getGenesisHash:async()=>MAINNET_GENESIS,getSignatureStatuses:async()=>({value:[null]}),isBlockhashValid:async()=>({value:true}),sendRawTransaction:async(bytes:Buffer)=>{const parsed=Transaction.from(bytes);sent.push(Buffer.from(bytes).toString("base64"));const {signatureText}=await import("../lib/mainnet-trade");return signatureText(parsed.signature!);}} as unknown as Connection;
    await expect(broadcastMainnetTrade({...terms,signedTransaction:preview.transaction},connection)).rejects.toThrow();expect(sent).toHaveLength(0);
    tx.partialSign(key);const encoded=tx.serialize().toString("base64");
    const one=await broadcastMainnetTrade({...terms,signedTransaction:encoded},connection);const two=await broadcastMainnetTrade({...terms,signedTransaction:encoded},connection);
    expect(one.signature).toBe(two.signature);expect(sent[0]).toBe(sent[1]);
    connection.getGenesisHash=async()=>"devnet";await expect(broadcastMainnetTrade({...terms,signedTransaction:encoded},connection)).rejects.toThrow("not Solana mainnet");expect(sent).toHaveLength(2);
  });
  it("keeps unknown delivery pending until finalized blockheight proves expiry",async()=>{
    const c={getGenesisHash:async()=>MAINNET_GENESIS,getSignatureStatuses:vi.fn(async()=>({value:[null]})),getBlockHeight:async()=>122} as unknown as Connection;
    expect((await mainnetTradeStatus("x",123,c)).state).toBe("pending");c.getBlockHeight=async()=>124;expect((await mainnetTradeStatus("x",123,c)).state).toBe("expired");
    c.getSignatureStatuses=async()=>({context:{slot:1},value:[{slot:1,confirmations:1,err:null,confirmationStatus:"confirmed"}]});expect((await mainnetTradeStatus("x",123,c)).state).toBe("confirmed");
    c.getSignatureStatuses=async()=>({context:{slot:1},value:[{slot:1,confirmations:1,err:{InstructionError:[0,"Custom"]},confirmationStatus:"confirmed"}]});expect((await mainnetTradeStatus("x",123,c)).state).toBe("confirmed");
    c.getSignatureStatuses=async()=>({context:{slot:1},value:[{slot:1,confirmations:null,err:{InstructionError:[0,"Custom"]},confirmationStatus:"finalized"}]});expect((await mainnetTradeStatus("x",123,c)).state).toBe("failed");
  });
});
