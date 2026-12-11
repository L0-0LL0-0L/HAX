import type { QuoteHandoff } from "./quote-handoff";
import { Buffer } from "buffer";
import type { PublicKey, Transaction } from "@solana/web3.js";
import { decodeTransaction, signatureText, validateTradeTransaction, type TradePreview } from "./mainnet-trade";

export type TradeWallet = {
  publicKey: PublicKey | null;
  connect(): Promise<unknown>;
  disconnect(): Promise<void>;
  signTransaction(tx: Transaction): Promise<Transaction>;
  on?(event: string, cb: () => void): void;
  removeListener?(event: string, cb: () => void): void;
};
export type PendingTrade = { preview: TradePreview; signature: string; signedTransaction: string; state: "pending" | "confirmed" | "finalized" | "failed" | "expired"; savedAt: number; provenance?: QuoteHandoff };
export const PENDING_TRADE_KEY = "hax.mainnet.pending.v1";
export const TRADE_HISTORY_KEY = "hax.mainnet.history.v1";
export function walletProvider(name: "Phantom" | "Solflare"): TradeWallet {
  const w = window as unknown as { phantom?: {solana?:TradeWallet}; solflare?:TradeWallet };
  const provider = name === "Phantom" ? w.phantom?.solana : w.solflare;
  if (!provider?.connect || !provider.signTransaction) throw Error(`Install or unlock the ${name} browser extension, then retry.`);
  return provider;
}
export function loadPending(): PendingTrade | null {
  const value = localStorage.getItem(PENDING_TRADE_KEY);
  if (!value) return null;
  const p = JSON.parse(value) as PendingTrade;
  if (!p.signature || !p.signedTransaction || !p.preview?.owner) throw Error("Saved trade is unreadable. Do not place another trade until you check your wallet history.");
  return p;
}
export async function signReviewedTrade(wallet: TradeWallet, preview: TradePreview, guard: () => void = () => {}): Promise<PendingTrade> {
  if (wallet.publicKey?.toBase58() !== preview.owner) throw Error("Wallet changed. Prepare a new quote.");
  if (Date.now() >= preview.expiresAt) throw Error("Quote expired. Prepare a new quote.");
  guard();
  const tx = decodeTransaction(preview.transaction);
  validateTradeTransaction(tx, preview);
  const expectedMessage = tx.serializeMessage().toString("base64");
  const signed = await wallet.signTransaction(tx);
  if (signed.serializeMessage().toString("base64") !== expectedMessage) throw Error("Wallet changed the reviewed transaction. Nothing was submitted.");
  if (!signed.signature || !signed.verifySignatures()) throw Error("Wallet did not return a valid signature.");
  if (Date.now() >= preview.expiresAt) throw Error("Quote expired during approval. Nothing was submitted. Prepare a fresh quote.");
  guard();
  return { preview, signature:signatureText(signed.signature), signedTransaction:Buffer.from(signed.serialize()).toString("base64"), state:"pending", savedAt:Date.now() };
}
export function persistPending(p: PendingTrade) {
  localStorage.setItem(PENDING_TRADE_KEY, JSON.stringify(p));
  if (loadPending()?.signature !== p.signature) throw Error("Could not save the transaction. Nothing was submitted.");
}
export function finishPending(p: PendingTrade) {
  if (loadPending()?.signature !== p.signature) return;
  const history = JSON.parse(localStorage.getItem(TRADE_HISTORY_KEY) || "[]") as PendingTrade[];
  const clean = {...p, signedTransaction:"", preview:{...p.preview,transaction:""}};
  localStorage.setItem(TRADE_HISTORY_KEY,JSON.stringify([clean,...history.filter(h=>h.signature!==p.signature)].slice(0,20)));
  localStorage.removeItem(PENDING_TRADE_KEY);
}
