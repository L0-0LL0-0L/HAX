import {
  PublicKey,
  Transaction,
  VersionedTransaction,
  type Connection,
} from "@solana/web3.js";
import { approvedService } from "./service-manifest";
import {
  bindPaymentInvoice,
  serviceHash,
  SERVICE_USDC,
  type ServiceInvoice,
  type ServiceManifest,
} from "./service-wire";
import {
  paymentInstructions,
  validateServicePayment,
  decodeTransaction,
  type PaymentPreview,
} from "./service-payment";
import {
  associatedAddress,
  MAINNET_GENESIS,
  TOKEN_PROGRAM,
  signatureText,
} from "./mainnet-trade";
import { mainnetConnection, mainnetTradeStatus } from "./mainnet-trade.server";
export type PaymentInput = {
  manifest: ServiceManifest;
  invoice: ServiceInvoice;
};
export function checkedPayment(d: PaymentInput, now = Date.now()) {
  const m = approvedService(d.manifest, now);
  const i = bindPaymentInvoice(d.invoice, m, now);
  return { m, i };
}
async function genesis(c: Connection) {
  if ((await c.getGenesisHash()) !== MAINNET_GENESIS)
    throw Error("RPC is not Solana mainnet.");
}
function tokenAccount(
  a: Awaited<ReturnType<Connection["getAccountInfo"]>>,
  owner: PublicKey,
) {
  if (
    !a ||
    !a.owner.equals(new PublicKey(TOKEN_PROGRAM)) ||
    a.data.length !== 165 ||
    !new PublicKey(a.data.subarray(0, 32)).equals(
      new PublicKey(SERVICE_USDC),
    ) ||
    !new PublicKey(a.data.subarray(32, 64)).equals(owner) ||
    a.data[108] !== 1
  )
    throw Error("Invalid or missing USDC token account.");
  return a.data.readBigUInt64LE(64);
}
export async function prepareServicePayment(
  d: PaymentInput,
  c = mainnetConnection(),
): Promise<PaymentPreview> {
  const { m, i } = checkedPayment(d);
  await genesis(c);
  const payer = new PublicKey(i.payer),
    payout = new PublicKey(i.payout);
  const [source, destination, sol, rent, block] = await Promise.all([
    c.getAccountInfo(associatedAddress(payer, SERVICE_USDC)),
    c.getAccountInfo(associatedAddress(payout, SERVICE_USDC)),
    c.getBalance(payer),
    c.getMinimumBalanceForRentExemption(165),
    c.getLatestBlockhash("confirmed"),
  ]);
  if (tokenAccount(source, payer) < BigInt(i.feeAtoms))
    throw Error("Insufficient USDC balance.");
  if (destination) tokenAccount(destination, payout);
  const tx = new Transaction({ feePayer: payer, ...block }).add(
    ...paymentInstructions(i, !destination),
  );
  validateServicePayment(tx, i);
  const networkFeeLamports = (
    await c.getFeeForMessage(tx.compileMessage(), "confirmed")
  ).value;
  if (networkFeeLamports === null)
    throw Error("Blockhash expired. Refresh the invoice payment.");
  const rentLamports = destination ? 0 : rent;
  if (sol < networkFeeLamports + rentLamports)
    throw Error("Insufficient SOL for network fees and token-account rent.");
  const sim = await c.simulateTransaction(
    new VersionedTransaction(tx.compileMessage()),
    { sigVerify: false, commitment: "confirmed" },
  );
  if (sim.value.err)
    throw Error("Payment simulation failed. Check balances and refresh.");
  const expiresAt = Math.min(i.expiresAt, Date.now() + 45000);
  if (expiresAt < Date.now() + 5000)
    throw Error("Invoice expired. Request a new invoice.");
  return {
    invoice: i,
    manifestHash: serviceHash(m),
    transaction: tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64"),
    networkFeeLamports,
    rentLamports,
    expiresAt,
    lastValidBlockHeight: block.lastValidBlockHeight,
  };
}
export async function broadcastServicePayment(
  d: PaymentInput & { signedTransaction: string },
  c = mainnetConnection(),
) {
  const tx = decodeTransaction(d.signedTransaction); // retries may reconcile an invoice that expired after signing; never construct a new one
  const at = Math.min(Date.now(), d.invoice.expiresAt - 1);
  const { i } = checkedPayment(d, at);
  validateServicePayment(tx, i);
  if (!tx.signature || !tx.verifySignatures())
    throw Error("Valid payment wallet signature required.");
  await genesis(c);
  const signature = signatureText(tx.signature);
  const existing = (
    await c.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    })
  ).value[0];
  if (existing) return { signature };
  if (
    Date.now() >= i.expiresAt ||
    !(
      await c.isBlockhashValid(tx.recentBlockhash!, { commitment: "confirmed" })
    ).value
  )
    throw Error(
      "Payment expired. Reconcile saved signature before another approval.",
    );
  const sent = await c.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
    maxRetries: 0,
  });
  if (sent !== signature) throw Error("Unexpected payment signature.");
  return { signature };
}
export async function servicePaymentStatus(
  signature: string,
  lastValidBlockHeight: number,
  signedTransaction: string,
  c = mainnetConnection(),
) {
  const tx = decodeTransaction(signedTransaction);
  if (
    !tx.signature ||
    !tx.verifySignatures() ||
    signatureText(tx.signature) !== signature
  )
    throw Error("Saved payment signature mismatch.");
  await genesis(c);
  const value = (
    await c.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    })
  ).value[0];
  if (value?.confirmationStatus === "finalized")
    return value.err
      ? { state: "failed" as const }
      : { state: "finalized" as const };
  if (value?.confirmationStatus === "confirmed")
    return { state: "confirmed" as const };
  if (value) return { state: "pending" as const };
  if (
    !(
      await c.isBlockhashValid(tx.recentBlockhash!, { commitment: "confirmed" })
    ).value &&
    !(
      await c.isBlockhashValid(tx.recentBlockhash!, { commitment: "finalized" })
    ).value &&
    (await c.getBlockHeight("finalized")) > lastValidBlockHeight
  ) {
    const again = (
      await c.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      })
    ).value[0];
    if (!again) return { state: "expired" as const };
  }
  return { state: "pending" as const };
}
