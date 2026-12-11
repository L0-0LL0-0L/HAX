import { Buffer } from "buffer";
import {
  ComputeBudgetProgram,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  serviceInvoiceSchema,
  SERVICE_USDC,
  type ServiceInvoice,
} from "./service-wire.js";
import {
  associatedAddress,
  ATA_PROGRAM,
  TOKEN_PROGRAM,
  decodeTransaction,
  signatureText,
} from "./mainnet-trade.js";
export const SERVICE_MEMO = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export type PaymentPreview = {
  invoice: ServiceInvoice;
  manifestHash: string;
  transaction: string;
  networkFeeLamports: number;
  rentLamports: number;
  expiresAt: number;
  lastValidBlockHeight: number;
};
export function paymentInstructions(i: ServiceInvoice, createAta: boolean) {
  serviceInvoiceSchema.parse(i);
  const payer = new PublicKey(i.payer),
    payout = new PublicKey(i.payout),
    mint = new PublicKey(SERVICE_USDC),
    source = associatedAddress(payer, SERVICE_USDC),
    destination = associatedAddress(payout, SERVICE_USDC);
  if (
    payer.equals(payout) ||
    !PublicKey.isOnCurve(payer.toBytes()) ||
    !PublicKey.isOnCurve(payout.toBytes())
  )
    throw Error("Use distinct customer and provider wallets.");
  const list: TransactionInstruction[] = [];
  if (createAta)
    list.push(
      new TransactionInstruction({
        programId: new PublicKey(ATA_PROGRAM),
        keys: [
          { pubkey: payer, isSigner: true, isWritable: true },
          { pubkey: destination, isSigner: false, isWritable: true },
          { pubkey: payout, isSigner: false, isWritable: false },
          { pubkey: mint, isSigner: false, isWritable: false },
          {
            pubkey: SystemProgram.programId,
            isSigner: false,
            isWritable: false,
          },
          {
            pubkey: new PublicKey(TOKEN_PROGRAM),
            isSigner: false,
            isWritable: false,
          },
        ],
        data: Buffer.from([1]),
      }),
    );
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(BigInt(i.feeAtoms), 1);
  data[9] = 6;
  list.push(
    new TransactionInstruction({
      programId: new PublicKey(TOKEN_PROGRAM),
      keys: [
        { pubkey: source, isSigner: false, isWritable: true },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: destination, isSigner: false, isWritable: true },
        { pubkey: payer, isSigner: true, isWritable: false },
      ],
      data,
    }),
    new TransactionInstruction({
      programId: new PublicKey(SERVICE_MEMO),
      keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
      data: Buffer.from(i.reference),
    }),
  );
  return list;
}
/** Exact allowlist. No arbitrary instructions, transfer recipient, signer, memo, priority price or amount. */
export function validateServicePayment(tx: Transaction, i: ServiceInvoice) {
  serviceInvoiceSchema.parse(i);
  const payer = new PublicKey(i.payer);
  if (
    !tx.feePayer?.equals(payer) ||
    tx.compileMessage().header.numRequiredSignatures !== 1 ||
    tx.instructions.length < 2 ||
    tx.instructions.length > 5
  )
    throw Error("Payment message does not match invoice.");
  let ata = 0,
    transfer = 0,
    memo = 0,
    limit = 0,
    price = 0;
  for (const ix of tx.instructions) {
    const p = ix.programId.toBase58();
    if (p === ComputeBudgetProgram.programId.toBase58()) {
      if (ix.keys.length) throw Error("Unexpected compute accounts.");
      if (
        ix.data.length === 5 &&
        ix.data[0] === 2 &&
        ++limit === 1 &&
        ix.data.readUInt32LE(1) > 0 &&
        ix.data.readUInt32LE(1) <= 200000
      )
        continue;
      if (
        ix.data.length === 9 &&
        ix.data[0] === 3 &&
        ++price === 1 &&
        ix.data.readBigUInt64LE(1) <= 10000n
      )
        continue;
      throw Error("Payment compute fee exceeds cap.");
    }
    const expected = paymentInstructions(i, true).find((x) =>
      x.programId.equals(ix.programId),
    );
    if (
      !expected ||
      !expected.data.equals(ix.data) ||
      expected.keys.length !== ix.keys.length ||
      expected.keys.some(
        (k, n) =>
          !k.pubkey.equals(ix.keys[n]!.pubkey) ||
          (k.isSigner && !ix.keys[n]!.isSigner) ||
          (k.isWritable && !ix.keys[n]!.isWritable) ||
          (ix.keys[n]!.isSigner && !ix.keys[n]!.pubkey.equals(payer)),
      )
    )
      throw Error("Payment message does not match invoice.");
    if (
      (p === ATA_PROGRAM && ++ata > 1) ||
      (p === TOKEN_PROGRAM && ++transfer > 1) ||
      (p === SERVICE_MEMO && ++memo > 1)
    )
      throw Error("Duplicate payment instruction.");
  }
  if (transfer !== 1 || memo !== 1)
    throw Error("Missing invoice transfer or opaque reference.");
}
export type PaymentEvidence = {
  signature: string;
  finalized: boolean;
  err: unknown;
  blockTime: number | null;
  transaction: Transaction;
  keys: string[];
  pre: {
    accountIndex: number;
    mint: string;
    owner?: string;
    uiTokenAmount: { amount: string; decimals: number };
  }[];
  post: {
    accountIndex: number;
    mint: string;
    owner?: string;
    uiTokenAmount: { amount: string; decimals: number };
  }[];
};
/** Provider independently obtains this evidence from its own mainnet RPC, not from the customer. */
export function classifyPaymentEvidence(
  e: PaymentEvidence,
  i: ServiceInvoice,
  signature: string,
): "timely" | "late" {
  if (
    !e.transaction.signature ||
    signatureText(e.transaction.signature) !== signature ||
    !e.transaction.verifySignatures() ||
    !e.finalized ||
    e.err ||
    e.signature !== signature ||
    !e.blockTime ||
    e.blockTime * 1000 < i.issuedAt - 2000
  )
    throw Error("Payment not finalized, failed or unbound.");
  validateServicePayment(e.transaction, i);
  const src = associatedAddress(
      new PublicKey(i.payer),
      SERVICE_USDC,
    ).toBase58(),
    dst = associatedAddress(new PublicKey(i.payout), SERVICE_USDC).toBase58();
  const balance = (
    rows: PaymentEvidence["pre"],
    account: string,
    owner: string,
    optional = false,
  ) => {
    const b = rows.find((b) => e.keys[b.accountIndex] === account);
    if (!b && optional) return 0n;
    if (
      !b ||
      b.mint !== SERVICE_USDC ||
      b.owner !== owner ||
      b.uiTokenAmount.decimals !== 6 ||
      !/^\d{1,20}$/.test(b.uiTokenAmount.amount)
    )
      throw Error("Payment token owner or mint mismatch.");
    return BigInt(b.uiTokenAmount.amount);
  };
  if (
    balance(e.pre, src, i.payer) - balance(e.post, src, i.payer) !==
      BigInt(i.feeAtoms) ||
    balance(e.post, dst, i.payout) - balance(e.pre, dst, i.payout, true) !==
      BigInt(i.feeAtoms)
  )
    throw Error("Payment balance delta mismatch.");
  return e.blockTime * 1000 > i.expiresAt ? "late" : "timely";
}
/** Compatibility helper: only timely verified transfers authorize analysis. */
export function verifyPaymentEvidence(
  e: PaymentEvidence,
  i: ServiceInvoice,
  signature: string,
) {
  if (classifyPaymentEvidence(e, i, signature) !== "timely")
    throw Error("Payment expired; refund resolution required.");
}
export { decodeTransaction };
