import { Buffer } from "buffer";
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey, Transaction } from "@solana/web3.js";

/** Why a wallet's returned transaction was refused; nothing is ever submitted after either. */
export class WalletSignError extends Error {
  constructor(
    readonly code: "message_changed" | "invalid_signature",
    message: string,
  ) {
    super(message);
    this.name = "WalletSignError";
  }
}
const changed = () =>
  new WalletSignError(
    "message_changed",
    "Wallet returned a changed transaction (fee, blockhash, recipient, amount or instructions differ from the one reviewed). Nothing was submitted. Turn off wallet fee or transaction edits for this approval, then prepare again.",
  );
const unsigned = () =>
  new WalletSignError(
    "invalid_signature",
    "Wallet did not return a valid signature from the reviewed paying account. Nothing was submitted. Unlock and select that account in the wallet, then approve again.",
  );

/** Copy any byte view (other realm, other library, plain Uint8Array) into our own Buffer. */
function ownBytes(value: unknown): Buffer | null {
  if (!ArrayBuffer.isView(value)) return null;
  return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
}

/** The exact message bytes the user reviewed; capture before handing the transaction to a wallet. */
export function reviewedMessage(tx: Transaction): Buffer {
  const bytes = ownBytes(tx.serializeMessage());
  if (!bytes) throw Error("Reviewed transaction unreadable.");
  return bytes;
}

/**
 * Accept a wallet's return value only when its wire bytes carry exactly the reviewed message and a
 * valid signature from the single reviewed payer. Wallet objects are never trusted: bytes are copied
 * into our Buffer and re-read with our own Transaction class. Callers re-run their allowlist on the result.
 */
export function acceptWalletSigned(
  returned: unknown,
  expected: Buffer,
  payer: string,
): { transaction: Transaction; wire: Buffer } {
  const count = expected[0];
  if (count !== 1) throw Error("Reviewed transaction must have exactly one signer.");
  let wire = ownBytes(returned);
  if (!wire) {
    const source = returned as {
      serialize?: (config?: object) => unknown;
      serializeMessage?: () => unknown;
    } | null;
    if (!source || typeof source.serialize !== "function") throw unsigned();
    try {
      wire = ownBytes(source.serialize({ requireAllSignatures: false, verifySignatures: false }));
    } catch {
      let message: Buffer | null = null;
      try {
        message = ownBytes(source.serializeMessage?.());
      } catch {
        /* fall through to signature error */
      }
      throw message && !message.equals(expected) ? changed() : unsigned();
    }
    if (!wire) throw unsigned();
  }
  if (wire.length !== 65 + expected.length || wire[0] !== 1 || !wire.subarray(65).equals(expected))
    throw changed();
  const signature = wire.subarray(1, 65);
  let valid = false;
  try {
    valid = ed25519.verify(signature, expected, new PublicKey(payer).toBytes());
  } catch {
    valid = false;
  }
  if (!valid) throw unsigned();
  const transaction = Transaction.from(wire);
  const local = ownBytes(transaction.serializeMessage());
  if (!local?.equals(expected)) throw changed();
  if (
    transaction.signatures.length !== 1 ||
    transaction.signatures[0]?.publicKey.toBase58() !== payer ||
    transaction.feePayer?.toBase58() !== payer ||
    !transaction.signature ||
    !transaction.verifySignatures()
  )
    throw unsigned();
  return { transaction, wire };
}
