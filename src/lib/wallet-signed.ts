import { Buffer } from "buffer";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Message, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";

/** What differs between the reviewed message and the one a wallet returned. Never carries bytes, keys or addresses. */
export type WalletMismatch =
  | "blockhash"
  | "fee"
  | "signer"
  | "instructions"
  | "layout"
  | "version"
  | "malformed";
const MISMATCH_TEXT: Record<WalletMismatch, string> = {
  blockhash: "the recent blockhash was replaced",
  fee: "compute-budget or priority-fee instructions were added, removed or changed",
  signer: "the fee payer or required signers differ",
  instructions: "instruction accounts or data differ",
  layout: "the same instructions came back in a different account order or encoding",
  version: "a versioned (v0) transaction came back instead of the reviewed legacy one",
  malformed: "the returned bytes are not a readable single-signer transaction",
};
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

/** Why a wallet's returned transaction was refused; nothing is ever submitted after either. */
export class WalletSignError extends Error {
  constructor(
    readonly code: "message_changed" | "invalid_signature",
    message: string,
    /** Local, non-identifying diagnosis only. */
    readonly reasons: readonly (WalletMismatch | "unsigned" | "signature")[] = [],
  ) {
    super(message);
    this.name = "WalletSignError";
  }
}
function refuse(error: WalletSignError): never {
  try {
    // local console only: category names, no bytes, signatures, keys or addresses
    console.warn(`[hax] wallet return refused: ${error.code} (${error.reasons.join(", ")})`);
  } catch {
    /* diagnostics must never affect the refusal */
  }
  throw error;
}
const changed = (reasons: WalletMismatch[]) =>
  refuse(
    new WalletSignError(
      "message_changed",
      `Wallet returned a transaction that differs from the one reviewed: ${reasons.map((r) => MISMATCH_TEXT[r]).join("; ")}. Nothing was submitted.${reasons.includes("fee") ? " Turn off wallet fee edits for this approval, then prepare again." : " Prepare again; if it repeats, report the reason shown here."}`,
      reasons,
    ),
  );
const unsigned = (missing: boolean) =>
  refuse(
    new WalletSignError(
      "invalid_signature",
      `Wallet did not return a valid signature from the reviewed paying account (${missing ? "no signature came back" : "the returned signature is not over the reviewed transaction by that account"}). Nothing was submitted. Unlock and select that account in the wallet, then approve again.`,
      [missing ? "unsigned" : "signature"],
    ),
  );

/** Copy any byte view (other realm, other library, plain Uint8Array) into our own Buffer. */
function ownBytes(value: unknown): Buffer | null {
  if (!ArrayBuffer.isView(value)) return null;
  return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
}
const attempt = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

/** The exact message bytes the user reviewed; capture before handing the transaction to a wallet. */
export function reviewedMessage(tx: Transaction): Buffer {
  const bytes = ownBytes(tx.serializeMessage());
  if (!bytes) throw Error("Reviewed transaction unreadable.");
  return bytes;
}

/**
 * Wrap the reviewed LEGACY message so a wallet signs its compiled bytes instead of recompiling a
 * legacy Transaction object with its own library. The wire format stays legacy (no v0, no lookup
 * tables); refuses unless the wrapper serializes to exactly the reviewed bytes.
 */
export function frozenForWallet(expected: Buffer): VersionedTransaction {
  const fail = () => Error("Reviewed transaction could not be frozen for the wallet. Nothing was sent to the wallet.");
  if (expected[0] !== 1) throw fail();
  let frozen: VersionedTransaction;
  try {
    frozen = new VersionedTransaction(Message.from(expected));
  } catch {
    throw fail();
  }
  const message = ownBytes(frozen.message.serialize()),
    wire = ownBytes(frozen.serialize());
  if (
    frozen.version !== "legacy" ||
    !message?.equals(expected) ||
    !wire ||
    wire.length !== 65 + expected.length ||
    wire[0] !== 1 ||
    !wire.subarray(65).equals(expected) ||
    wire.subarray(1, 65).some((b) => b !== 0)
  )
    throw fail();
  return frozen;
}

type Shape = { program: string; data: string; accounts: string[] };
function shapes(m: Message): { fee: string; rest: string } {
  const fee: Shape[] = [],
    rest: Shape[] = [];
  for (const ix of m.compiledInstructions) {
    const program = m.accountKeys[ix.programIdIndex]?.toBase58() ?? "?";
    (program === COMPUTE_BUDGET ? fee : rest).push({
      program,
      data: Buffer.from(ix.data).toString("hex"),
      accounts: ix.accountKeyIndexes.map(
        (n) =>
          `${m.accountKeys[n]?.toBase58() ?? "?"}:${m.isAccountSigner(n) ? 1 : 0}${m.isAccountWritable(n) ? 1 : 0}`,
      ),
    });
  }
  return { fee: JSON.stringify(fee), rest: JSON.stringify(rest) };
}
/** Classify a genuine mismatch. Runs only on the refusal path and never influences acceptance. */
export function diagnoseMismatch(returned: Buffer, expected: Buffer): WalletMismatch[] {
  if (!returned.length) return ["malformed"];
  if (returned[0]! & 0x80) return ["version"];
  let a: Message, b: Message;
  try {
    a = Message.from(expected);
    b = Message.from(returned);
    if (!ownBytes(b.serialize())?.equals(returned)) return ["malformed"];
  } catch {
    return ["malformed"];
  }
  const reasons: WalletMismatch[] = [];
  if (
    a.header.numRequiredSignatures !== b.header.numRequiredSignatures ||
    !a.accountKeys[0] ||
    !b.accountKeys[0] ||
    !a.accountKeys[0].equals(b.accountKeys[0])
  )
    reasons.push("signer");
  if (a.recentBlockhash !== b.recentBlockhash) reasons.push("blockhash");
  const x = attempt(() => shapes(a)),
    y = attempt(() => shapes(b));
  if (!x || !y) return reasons.length ? reasons : ["malformed"];
  if (x.fee !== y.fee) reasons.push("fee");
  if (x.rest !== y.rest) reasons.push("instructions");
  return reasons.length ? reasons : ["layout"];
}

/** Message bytes after the signature section of a wire transaction, or null when unreadable. */
function wireMessage(wire: Buffer): Buffer | null {
  const n = wire[0] ?? 0;
  return n >= 1 && n < 128 && wire.length > 1 + 64 * n ? wire.subarray(1 + 64 * n) : null;
}

/**
 * Accept a wallet's return value only when it carries a valid signature from the single reviewed
 * payer over exactly the reviewed message bytes. Wallet objects are never trusted: bytes are copied
 * into our Buffer, unreadable or versioned wires fail closed, and the result is rebuilt from OUR
 * reviewed bytes plus that verified signature,
 * so a foreign object that re-encodes the message on serialization cannot change what is saved, and
 * a signature over any changed message (blockhash, fee, accounts, data, signers) never verifies.
 * Callers re-run their allowlist on the result.
 */
export function acceptWalletSigned(
  returned: unknown,
  expected: Buffer,
  payer: string,
): { transaction: Transaction; wire: Buffer } {
  if (expected[0] !== 1) throw Error("Reviewed transaction must have exactly one signer.");
  const key = attempt(() => new PublicKey(payer).toBytes());
  if (!key) throw Error("Reviewed paying account unreadable.");
  const source = (typeof returned === "object" && returned !== null ? returned : null) as {
    serialize?: (config?: object) => unknown;
    serializeMessage?: () => unknown;
    message?: { serialize?: () => unknown };
    signatures?: unknown;
    signature?: unknown;
  } | null;

  let wire = ownBytes(returned);
  const isBytes = !!wire;
  if (!wire && source && typeof source.serialize === "function")
    wire = attempt(() =>
      ownBytes(source.serialize!({ requireAllSignatures: false, verifySignatures: false })),
    );

  // a returned wire must itself be a readable legacy transaction before anything is taken from it
  if (wire) {
    const message = wireMessage(wire);
    if (!message) changed(["malformed"]);
    else if (!message.equals(expected)) {
      const reasons = diagnoseMismatch(message, expected);
      if (reasons.includes("malformed") || reasons.includes("version")) changed(reasons);
    }
  }

  // every place a wallet may have put the payer signature
  const candidates: Buffer[] = [];
  const add = (value: unknown) => {
    const bytes = ownBytes(value);
    if (bytes?.length === 64) candidates.push(bytes);
  };
  if (wire && wire[0] === 1 && wire.length >= 65) add(wire.subarray(1, 65));
  if (source && !isBytes) {
    const list = attempt(() => source.signatures);
    if (Array.isArray(list) && list.length === 1) {
      add(list[0]);
      add(attempt(() => (list[0] as { signature?: unknown } | null)?.signature));
    }
    add(attempt(() => source.signature));
  }
  const signature = candidates.find(
    (s) => attempt(() => ed25519.verify(s, expected, key)) === true,
  );

  if (!signature) {
    let message = wire ? wireMessage(wire) : null;
    if (!message && source && !isBytes)
      message =
        attempt(() => ownBytes(source.serializeMessage?.())) ??
        attempt(() => ownBytes(source.message?.serialize?.()));
    if (message && !message.equals(expected)) changed(diagnoseMismatch(message, expected));
    unsigned(candidates.every((s) => s.every((b) => b === 0)));
  }

  // rebuild from the reviewed bytes and the verified signature only
  const exact = Buffer.concat([Buffer.from([1]), signature!, expected]);
  const transaction = Transaction.from(exact);
  const local = ownBytes(transaction.serializeMessage());
  if (!local?.equals(expected)) changed(["layout"]);
  if (
    transaction.signatures.length !== 1 ||
    transaction.signatures[0]?.publicKey.toBase58() !== payer ||
    transaction.feePayer?.toBase58() !== payer ||
    !transaction.signature ||
    !transaction.verifySignatures()
  )
    unsigned(false);
  return { transaction, wire: exact };
}
