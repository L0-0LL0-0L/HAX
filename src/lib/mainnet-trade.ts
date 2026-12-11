import { Buffer } from "buffer";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";

export const TRADE_POOL = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const DLMM_PROGRAM = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export type TradeSide = "SOL_TO_USDC" | "USDC_TO_SOL";
export type TradeTerms = { owner: string; side: TradeSide; amountAtoms: string; slippageBps: number };
export type TradePreview = TradeTerms & {
  transaction: string; minOutAtoms: string; estimatedOutAtoms: string; feeAtoms: string; feeMint: string;
  priceImpactPct: string; networkFeeLamports: number; rentLamports: number; balanceLamports: number;
  expiresAt: number; lastValidBlockHeight: number; pool: string;
};
export type TradeStatus = { state: "pending" | "confirmed" | "finalized" | "failed" | "expired"; error?: string };
export function tradeMints(side: TradeSide) {
  return side === "SOL_TO_USDC" ? [SOL_MINT, USDC_MINT] as const : [USDC_MINT, SOL_MINT] as const;
}
export function parseAmount(value: string, decimals: number): string {
  if (!/^\d+(\.\d+)?$/.test(value) || value.length > 32) throw Error("Enter a positive decimal amount.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) throw Error(`Use at most ${decimals} decimal places.`);
  const n = BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
  if (n <= 0n || n > 18446744073709551615n) throw Error("Amount is outside the supported range.");
  return n.toString();
}
export function displayAtoms(value: string | number, decimals: number): string {
  const digits = BigInt(value).toString().padStart(decimals + 1, "0");
  return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`.replace(/\.?0+$/, "");
}
export function checkedTrade(t: TradeTerms): TradeTerms {
  if (!PublicKey.isOnCurve(new PublicKey(t.owner).toBytes())) throw Error("Use a wallet signing address.");
  if (!["SOL_TO_USDC", "USDC_TO_SOL"].includes(t.side)) throw Error("Unsupported trading pair.");
  if (!/^[1-9]\d{0,19}$/.test(t.amountAtoms)) throw Error("Invalid input amount.");
  // Conservative release limits, enforced again by the broadcast endpoint.
  if (BigInt(t.amountAtoms) > (t.side === "SOL_TO_USDC" ? 1000000000n : 1000000000n)) throw Error("This release supports at most 1 SOL or 1,000 USDC per trade.");
  if (!Number.isInteger(t.slippageBps) || t.slippageBps < 1 || t.slippageBps > 100) throw Error("Slippage must be between 1 and 100 bps.");
  return t;
}
export function associatedAddress(owner: PublicKey, mint: string): PublicKey {
  return PublicKey.findProgramAddressSync([owner.toBuffer(), new PublicKey(TOKEN_PROGRAM).toBuffer(), new PublicKey(mint).toBuffer()], new PublicKey(ATA_PROGRAM))[0];
}
export function decodeTransaction(encoded: string): Transaction {
  if (encoded.length > 1800 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw Error("Invalid transaction encoding.");
  return Transaction.from(Buffer.from(encoded, "base64"));
}

/** Independently check the exact wallet message in both browser and broadcaster. */
export function validateTradeTransaction(tx: Transaction, terms: TradeTerms & { minOutAtoms: string }) {
  checkedTrade(terms);
  if (!/^[1-9]\d{0,19}$/.test(terms.minOutAtoms)) throw Error("Invalid minimum output.");
  const owner = new PublicKey(terms.owner);
  if (!tx.feePayer?.equals(owner) || tx.compileMessage().header.numRequiredSignatures !== 1) throw Error("Unexpected transaction signer.");
  if (tx.instructions.length > 9) throw Error("Unexpected transaction instructions.");
  const [input, output] = tradeMints(terms.side);
  const inAta = associatedAddress(owner, input), outAta = associatedAddress(owner, output);
  const solAta = associatedAddress(owner, SOL_MINT);
  let swaps = 0, transfers = 0, syncs = 0, closes = 0, limits = 0, prices = 0;
  const created = new Set<string>();
  const eq = (ix: typeof tx.instructions[number], n: number, key: PublicKey | string) => ix.keys[n]?.pubkey.equals(new PublicKey(key));
  for (const ix of tx.instructions) {
    const p = ix.programId.toBase58(), d = ix.data;
    if (ix.keys.some(k => k.isSigner && !k.pubkey.equals(owner))) throw Error("Unexpected instruction signer.");
    if (p === DLMM_PROGRAM) {
      const noHooks = (d.length === 28 && d.readUInt32LE(24) === 0) || (d.length === 32 && d.subarray(24).equals(Buffer.from([2,0,0,0,0,0,1,0])));
      if (++swaps !== 1 || !noHooks || !d.subarray(0, 8).equals(Buffer.from([65,75,63,76,235,91,91,136])) ||
          d.readBigUInt64LE(8) !== BigInt(terms.amountAtoms) || d.readBigUInt64LE(16) !== BigInt(terms.minOutAtoms) ||
          ix.keys.length < 17 || ix.keys.length > 22 || !eq(ix,0,TRADE_POOL) || !eq(ix,4,inAta) || !eq(ix,5,outAta) ||
          ![SOL_MINT, USDC_MINT].includes(ix.keys[6]!.pubkey.toBase58()) || ![SOL_MINT, USDC_MINT].includes(ix.keys[7]!.pubkey.toBase58()) ||
          ix.keys[6]!.pubkey.equals(ix.keys[7]!.pubkey) || !eq(ix,9,DLMM_PROGRAM) || !eq(ix,10,owner) ||
          !eq(ix,11,TOKEN_PROGRAM) || !eq(ix,12,TOKEN_PROGRAM) || !eq(ix,13,"MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr") || !eq(ix,15,DLMM_PROGRAM)) throw Error("Swap does not match the reviewed trade.");
    } else if (p === ATA_PROGRAM) {
      const mint = ix.keys[3]?.pubkey.toBase58();
      if (!mint || ![input,output].includes(mint as typeof input) || created.has(mint) || (d.length !== 0 && !(d.length === 1 && d[0] === 1)) ||
          ix.keys.length < 6 || ix.keys.length > 7 || !eq(ix,0,owner) || !eq(ix,1,associatedAddress(owner,mint)) || !eq(ix,2,owner) || !eq(ix,4,SystemProgram.programId) || !eq(ix,5,TOKEN_PROGRAM)) throw Error("Unexpected account creation.");
      created.add(mint);
    } else if (p === SystemProgram.programId.toBase58()) {
      if (++transfers !== 1 || terms.side !== "SOL_TO_USDC" || d.length !== 12 || d.readUInt32LE(0) !== 2 || d.readBigUInt64LE(4) !== BigInt(terms.amountAtoms) || ix.keys.length !== 2 || !eq(ix,0,owner) || !eq(ix,1,solAta)) throw Error("Unexpected SOL transfer.");
    } else if (p === TOKEN_PROGRAM) {
      if (d.length === 1 && d[0] === 17 && ix.keys.length === 1 && eq(ix,0,solAta) && ++syncs === 1 && terms.side === "SOL_TO_USDC") continue;
      if (d.length === 1 && d[0] === 9 && ix.keys.length === 3 && eq(ix,0,solAta) && eq(ix,1,owner) && eq(ix,2,owner) && ++closes === 1) continue;
      throw Error("Unexpected token instruction.");
    } else if (p === ComputeBudgetProgram.programId.toBase58()) {
      if (ix.keys.length !== 0) throw Error("Unexpected compute accounts.");
      if (d.length === 5 && d[0] === 2 && ++limits === 1 && d.readUInt32LE(1) <= 1400000 && d.readUInt32LE(1) > 0) continue;
      if (d.length === 9 && d[0] === 3 && ++prices === 1 && d.readBigUInt64LE(1) <= 10000n) continue;
      throw Error("Unsupported compute fee.");
    } else throw Error("Unexpected program in transaction.");
  }
  if (swaps !== 1 || closes !== 1 || limits !== 1 || (terms.side === "SOL_TO_USDC" && (transfers !== 1 || syncs !== 1))) throw Error("Incomplete swap transaction.");
}

const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function signatureText(bytes: Uint8Array): string {
  let n = BigInt("0x" + Buffer.from(bytes).toString("hex")); let s = "";
  while (n) { s = alphabet[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
