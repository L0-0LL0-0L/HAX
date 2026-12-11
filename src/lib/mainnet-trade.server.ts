import DLMM, { getFeeMode } from "@meteora-ag/dlmm";
import { Connection, PublicKey, VersionedTransaction, ComputeBudgetProgram } from "@solana/web3.js";
import BN from "bn.js";
import { associatedAddress, checkedTrade, decodeTransaction, DLMM_PROGRAM, MAINNET_GENESIS, SOL_MINT, TOKEN_PROGRAM, TRADE_POOL, tradeMints, validateTradeTransaction, signatureText, type TradePreview, type TradeStatus, type TradeTerms } from "./mainnet-trade";



export function mainnetConnection() {
  const endpoint = process.env["HAX_SOLANA_RPC_URL"] || "https://api.mainnet-beta.solana.com";
  if (new URL(endpoint).protocol !== "https:") throw Error("Mainnet RPC must use HTTPS.");
  return new Connection(endpoint, { commitment: "confirmed", disableRetryOnRateLimit: true,
    fetch: async (url, init) => {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000), redirect: "manual" });
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) throw Error("Mainnet RPC redirect refused.");
      return res;
    } });
}
async function requireMainnet(c: Connection) {
  if (await c.getGenesisHash() !== MAINNET_GENESIS) throw Error("RPC is not Solana mainnet.");
}
export async function prepareMainnetTrade(input: TradeTerms, c = mainnetConnection()): Promise<TradePreview> {
  const terms = checkedTrade(input); await requireMainnet(c);
  const owner = new PublicKey(terms.owner), poolKey = new PublicKey(TRADE_POOL);
  const poolAccount = await c.getAccountInfo(poolKey);
  if (!poolAccount?.owner.equals(new PublicKey(DLMM_PROGRAM))) throw Error("Invalid Meteora pool.");
  const pool = await DLMM.create(c, poolKey, { cluster: "mainnet-beta" });
  const [inputMint, outputMint] = tradeMints(terms.side);
  const x = pool.lbPair.tokenXMint.toBase58(), y = pool.lbPair.tokenYMint.toBase58();
  if (!((x === inputMint && y === outputMint) || (y === inputMint && x === outputMint)) || pool.tokenX.owner.toBase58() !== TOKEN_PROGRAM || pool.tokenY.owner.toBase58() !== TOKEN_PROGRAM || pool.isSwapDisabled(owner)) throw Error("Unsupported or disabled pool.");
  const observedAt = pool.clock.unixTimestamp.toNumber() * 1000;
  if (Date.now() - observedAt > 30000 || observedAt > Date.now() + 2000) throw Error("Pool data is stale. Refresh the quote.");
  const solAta = associatedAddress(owner, SOL_MINT);
  const [solAccount, inAccount, balance, rent] = await Promise.all([
    c.getAccountInfo(solAta), c.getAccountInfo(associatedAddress(owner,inputMint)), c.getBalance(owner), c.getMinimumBalanceForRentExemption(165),
  ]);
  if (solAccount && (solAccount.data.length < 165 || solAccount.data.readBigUInt64LE(64) !== 0n)) throw Error("Unwrap your existing wrapped SOL before using this desk.");
  if (terms.side === "USDC_TO_SOL" && (!inAccount || inAccount.data.length < 165 || inAccount.data.readBigUInt64LE(64) < BigInt(terms.amountAtoms))) throw Error("Insufficient USDC balance.");
  const swapForY = x === inputMint;
  const bins = await pool.getBinArrayForSwap(swapForY, 4);
  const q = pool.swapQuote(new BN(terms.amountAtoms), swapForY, new BN(terms.slippageBps), bins, false);
  if (!q.consumedInAmount.eq(new BN(terms.amountAtoms)) || q.minOutAmount.isZero()) throw Error("Insufficient pool liquidity for the full trade.");
  if (!q.priceImpact.isFinite() || q.priceImpact.abs().gt(2)) throw Error("Price impact exceeds this release's 2% limit. Reduce the amount.");
  const tx = await pool.swap({ inToken: new PublicKey(inputMint), outToken: new PublicKey(outputMint), inAmount: new BN(terms.amountAtoms), minOutAmount: q.minOutAmount, lbPair: poolKey, user: owner, binArraysPubkey: q.binArraysPubkey });
  tx.instructions.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10000 }));
  validateTradeTransaction(tx, { ...terms, minOutAtoms: q.minOutAmount.toString() });
  const rentLamports = tx.instructions.filter(ix => ix.programId.toBase58() === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL").length * rent;
  const fee = (await c.getFeeForMessage(tx.compileMessage(), "confirmed")).value;
  if (fee === null) throw Error("Blockhash expired. Refresh the quote.");
  const debit = (terms.side === "SOL_TO_USDC" ? BigInt(terms.amountAtoms) : 0n) + BigInt(rentLamports + fee);
  if (BigInt(balance) < debit) throw Error("Insufficient SOL for the input, network fee and token-account rent.");
  const sim = await c.simulateTransaction(new VersionedTransaction(tx.compileMessage()), { sigVerify: false, commitment: "confirmed" });
  if (sim.value.err) throw Error("Mainnet simulation failed. Refresh the quote or check your balances.");
  const expiresAt = Math.min(Date.now() + 45000, observedAt + 60000);
  if (expiresAt < Date.now() + 10000) throw Error("Quote preparation took too long. Please retry.");
  return { ...terms, pool: TRADE_POOL, transaction: tx.serialize({requireAllSignatures:false,verifySignatures:false}).toString("base64"),
    minOutAtoms: q.minOutAmount.toString(), estimatedOutAtoms: q.outAmount.toString(), feeAtoms: q.fee.add(q.protocolFee).toString(),
    feeMint: getFeeMode(pool.lbPair,swapForY).feeOnInput ? inputMint : outputMint, priceImpactPct: q.priceImpact.toFixed(6),
    networkFeeLamports: fee, rentLamports, balanceLamports: balance, expiresAt, lastValidBlockHeight: tx.lastValidBlockHeight! };
}
export async function broadcastMainnetTrade(data: TradeTerms & { minOutAtoms: string; signedTransaction: string }, c = mainnetConnection()) {
  const tx = decodeTransaction(data.signedTransaction);
  validateTradeTransaction(tx,data);
  if (!tx.verifySignatures() || !tx.signature) throw Error("A valid wallet signature is required.");
  await requireMainnet(c);
  const signature = signatureText(tx.signature);
  // A retry always submits exactly the same signed bytes and therefore the same signature.
  const existing = (await c.getSignatureStatuses([signature], {searchTransactionHistory:true})).value[0];
  if (existing) return { signature };
  if (!(await c.isBlockhashValid(tx.recentBlockhash!, {commitment:"confirmed"})).value) throw Error("Transaction blockhash expired. Check status before creating another trade.");
  const sent = await c.sendRawTransaction(tx.serialize(), {skipPreflight:false,preflightCommitment:"confirmed",maxRetries:0});
  if (sent !== signature) throw Error("RPC returned an unexpected transaction signature.");
  return { signature };
}
export async function mainnetTradeStatus(signature: string, lastValidBlockHeight: number, c = mainnetConnection()): Promise<TradeStatus> {
  await requireMainnet(c);
  const value = (await c.getSignatureStatuses([signature], {searchTransactionHistory:true})).value[0];
  if (value?.err && value.confirmationStatus === "finalized") return {state:"failed", error: "The transaction failed on-chain. Network fees may have been charged."};
  if (value?.confirmationStatus === "finalized") return {state:"finalized"};
  if (value?.confirmationStatus === "confirmed") return {state:"confirmed"};
  if (value) return {state:"pending"};
  if (await c.getBlockHeight("finalized") > lastValidBlockHeight) {
    const again = (await c.getSignatureStatuses([signature], {searchTransactionHistory:true})).value[0];
    if (!again) return {state:"expired"};
  }
  return {state:"pending"};
}
