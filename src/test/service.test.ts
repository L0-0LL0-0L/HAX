// @vitest-environment node
// All on-chain payment evidence below is SIMULATED, using disposable unfunded fixture keys.
import { readFile } from "node:fs/promises";
import { beforeAll, describe, it, expect, vi } from "vitest";
import {
  Keypair,
  Message,
  MessageV0,
  Transaction,
  VersionedTransaction,
  SystemProgram,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import { setKem, createIdentity, signCard, verifyCard, seal, open } from "../lib/hax-crypto";
import {
  SERVICE_POOL,
  SERVICE_USDC,
  serviceHash,
  signService,
  verifyServiceManifest,
  bindRequest,
  bindInvoice,
  bindProof,
  limitsPass,
  serviceText,
  type ServiceManifest,
} from "../lib/service-wire";
import {
  paymentInstructions,
  validateServicePayment,
  verifyPaymentEvidence,
  type PaymentEvidence,
  type PaymentPreview,
} from "../lib/service-payment";
import { associatedAddress, decodeTransaction, signatureText } from "../lib/mainnet-trade";
import {
  signServicePayment,
  persistServicePending,
  loadServicePending,
} from "../lib/service-customer";
import type { TradeWallet } from "../lib/trade-wallet";
import { WalletSignError, frozenForWallet } from "../lib/wallet-signed";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Buffer } from "buffer";
beforeAll(async () => {
  const b = await readFile("public/wasm/hax_mlkem.wasm");
  setKem(await instantiateLibcrux(Uint8Array.from(b).buffer));
});
function fixture() {
  const customer = createIdentity("Customer"),
    provider = createIdentity("Provider"),
    payer = Keypair.generate(),
    payee = Keypair.generate(),
    now = Date.now();
  const m = signService(
    {
      kind: "hax_service_manifest_v1",
      card: signCard(provider),
      service: "meteora_pretrade",
      serviceVersion: 1,
      network: "solana-mainnet",
      mint: SERVICE_USDC,
      decimals: 6,
      payout: payee.publicKey.toBase58(),
      feeAtoms: "100000",
      pool: SERVICE_POOL,
      direction: "SOL_TO_USDC",
      maxAmountAtoms: "1000000000",
      maxSlippageBps: 100,
      issuedAt: now,
      expiresAt: now + 86400000,
    },
    provider.sigSk,
  ) as ServiceManifest;
  verifyServiceManifest(m, verifyCard);
  const terms = {
    pool: SERVICE_POOL,
    direction: "SOL_TO_USDC" as const,
    amountAtoms: "10000000",
    slippageBps: 50,
    minOutAtoms: "500000",
    maxImpactBps: 50,
    maxFeeAtoms: "10000",
  };
  const r = bindRequest(
    signService(
      {
        kind: "hax_service_request_v1",
        customer: customer.id,
        customerKey: customer.sig,
        provider: provider.id,
        jobId: "a".repeat(32),
        service: m.service,
        manifestHash: serviceHash(m),
        termsHash: serviceHash(terms),
        feeAtoms: m.feeAtoms,
        terms,
        payer: payer.publicKey.toBase58(),
        issuedAt: now,
        expiresAt: now + 86400000,
      },
      customer.sigSk,
    ),
    m,
  );
  const request = seal(customer, m.card, serviceText(r), 86400000);
  const { terms: ignored, customerKey, signature: rs, ...binding } = r;
  const i = bindInvoice(
    signService(
      {
        ...binding,
        kind: "hax_service_invoice_v1",
        requestId: request.id,
        payout: m.payout,
        mint: m.mint,
        network: m.network,
        decimals: m.decimals,
        reference: serviceHash([
          "HAX-SERVICE-PAYMENT/1",
          r.customer,
          r.provider,
          r.jobId,
          r.manifestHash,
          r.termsHash,
          request.id,
        ]),
        issuedAt: now,
        expiresAt: now + 600000,
      },
      provider.sigSk,
    ),
    r,
    m,
    request.id,
  );
  const tx = new Transaction({
    feePayer: payer.publicKey,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 500,
  }).add(...paymentInstructions(i, true));
  tx.partialSign(payer);
  const signature = signatureText(tx.signature!),
    keys = tx.compileMessage().accountKeys.map((k) => k.toBase58()),
    src = keys.indexOf(associatedAddress(payer.publicKey, SERVICE_USDC).toBase58()),
    dst = keys.indexOf(associatedAddress(payee.publicKey, SERVICE_USDC).toBase58());
  const balance = (accountIndex: number, owner: string, amount: string) => ({
    accountIndex,
    owner,
    mint: SERVICE_USDC,
    uiTokenAmount: { amount, decimals: 6 },
  });
  const e: PaymentEvidence = {
    signature,
    finalized: true,
    err: null,
    blockTime: Math.ceil(now / 1000),
    transaction: tx,
    keys,
    pre: [balance(src, i.payer, "200000")],
    post: [balance(src, i.payer, "100000"), balance(dst, i.payout, "100000")],
  };
  return { customer, provider, payer, m, r, i, request, tx, e };
}
describe("HAX fixed-price service boundaries (simulated payments)", () => {
  it("uses real libcrux encrypted signed sender-bound request and exact pinned manifest/fee/invoice", () => {
    const f = fixture();
    expect(open(f.provider, f.request, signCard(f.customer))).toEqual(serviceText(f.r));
    expect(() => open(f.provider, f.request, signCard(createIdentity("Eve")))).toThrow();
    expect(() => verifyServiceManifest({ ...f.m, feeAtoms: "1" }, verifyCard)).toThrow();
    expect(() =>
      verifyServiceManifest(
        { ...f.m, payout: Keypair.generate().publicKey.toBase58() },
        verifyCard,
      ),
    ).toThrow();
    expect(() => bindRequest({ ...f.r, terms: { ...f.r.terms, amountAtoms: "1" } }, f.m)).toThrow();
    expect(() => bindInvoice({ ...f.i, feeAtoms: "1" }, f.r, f.m, f.request.id)).toThrow();
  });
  it("rejects stale manifest/invoice, wrong service limits, unbound proof replay across job/customer", () => {
    const f = fixture();
    expect(() => verifyServiceManifest(f.m, verifyCard, f.m.expiresAt)).toThrow();
    expect(() => bindInvoice(f.i, f.r, f.m, f.request.id, f.i.expiresAt)).toThrow();
    const proof = {
      kind: "hax_service_payment_v1",
      customer: f.r.customer,
      provider: f.r.provider,
      jobId: f.r.jobId,
      service: f.r.service,
      manifestHash: f.r.manifestHash,
      termsHash: f.r.termsHash,
      feeAtoms: f.r.feeAtoms,
      invoiceHash: serviceHash(f.i),
      signature: f.e.signature,
      submittedAt: Date.now(),
    };
    expect(bindProof(proof, f.i).jobId).toBe(f.r.jobId);
    expect(() => bindProof({ ...proof, jobId: "b".repeat(32) }, f.i)).toThrow();
    expect(() => bindProof({ ...proof, customer: createIdentity("Other").id }, f.i)).toThrow(); // Timing is decided by chain blockTime, so a late report of a timely payment still binds.
    expect(bindProof({ ...proof, submittedAt: f.i.expiresAt + 1 }, f.i).jobId).toBe(f.i.jobId);
    expect(() => bindProof({ ...proof, invoiceHash: "0".repeat(64) }, f.i)).toThrow();
  });
  it("requires exact finalized USDC TransferChecked and ownership/balance deltas, not client assertions", () => {
    const f = fixture();
    expect(() => verifyPaymentEvidence(f.e, f.i, f.e.signature)).not.toThrow();
    for (const e of [
      { ...f.e, finalized: false },
      { ...f.e, err: { InstructionError: [0, "failed"] } },
      { ...f.e, blockTime: Math.ceil(f.i.expiresAt / 1000) + 1 },
      { ...f.e, signature: signatureText(Keypair.generate().secretKey) },
      { ...f.e, post: f.e.post.map((b) => ({ ...b, owner: f.i.payer })) },
      { ...f.e, post: f.e.post.map((b) => ({ ...b, mint: "wrong" })) },
      {
        ...f.e,
        post: f.e.post.map((b) => ({ ...b, uiTokenAmount: { amount: "1", decimals: 6 } })),
      },
    ])
      expect(() => verifyPaymentEvidence(e, f.i, f.e.signature)).toThrow();
    const tx = decodeTransaction(f.tx.serialize().toString("base64"));
    tx.instructions[1]!.data.writeBigUInt64LE(1n, 1);
    expect(() => validateServicePayment(tx, f.i)).toThrow();
    expect(() =>
      validateServicePayment(f.tx, { ...f.i, payout: Keypair.generate().publicKey.toBase58() }),
    ).toThrow();
  });
  it("rejects extra transfers and over-cap compute fees, keeps opaque memo free of terms", () => {
    const f = fixture();
    expect(f.tx.instructions.at(-1)!.data.toString()).toBe(f.i.reference);
    const tx = decodeTransaction(f.tx.serialize().toString("base64"));
    tx.add(
      SystemProgram.transfer({
        fromPubkey: f.payer.publicKey,
        toPubkey: Keypair.generate().publicKey,
        lamports: 1,
      }),
    );
    expect(() => validateServicePayment(tx, f.i)).toThrow();
    const fee = decodeTransaction(f.tx.serialize().toString("base64"));
    fee.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10001 }));
    expect(() => validateServicePayment(fee, f.i)).toThrow();
  });
  it("computes exact inclusive minimum, actual pool fee and decimal impact limits", () => {
    const f = fixture(),
      q = {
        minOutAtoms: "500000",
        feeEstimateAtoms: "10000",
        priceImpactPct: "0.500000000000000000",
      };
    expect(limitsPass(f.r.terms, q)).toBe(true);
    expect(limitsPass(f.r.terms, { ...q, priceImpactPct: "0.500000000000000001" })).toBe(false);
    expect(limitsPass(f.r.terms, { ...q, minOutAtoms: "499999" })).toBe(false);
    expect(limitsPass(f.r.terms, { ...q, feeEstimateAtoms: "10001" })).toBe(false);
  });
  it("checks approval both sides of wallet, declines safely and durably saves signed bytes before broadcast", async () => {
    const f = fixture();
    const preview: PaymentPreview = {
      invoice: f.i,
      manifestHash: serviceHash(f.m),
      transaction: f.tx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64"),
      networkFeeLamports: 5000,
      rentLamports: 2000000,
      expiresAt: Date.now() + 45000,
      lastValidBlockHeight: 500,
    };
    const sign = vi.fn(async (v: VersionedTransaction) => {
        const tx = Transaction.from(v.serialize());
        tx.partialSign(f.payer);
        return tx;
      }),
      w = { publicKey: f.payer.publicKey, signTransaction: sign } as unknown as TradeWallet;
    await expect(
      signServicePayment(w, preview, () => {
        throw Error("unapproved");
      }),
    ).rejects.toThrow();
    expect(sign).not.toHaveBeenCalled();
    let checks = 0;
    await expect(
      signServicePayment(w, preview, () => {
        if (++checks === 2) throw Error("changed");
      }),
    ).rejects.toThrow("changed");
    const p = await signServicePayment(w, preview, () => {}),
      data = new Map<string, string>(),
      store = {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => {
          data.set(k, v);
        },
      };
    persistServicePending(store, p);
    expect(loadServicePending(store)?.signedTransaction).toBe(p.signedTransaction);
    await expect(signServicePayment(w, { ...preview, expiresAt: 0 }, () => {})).rejects.toThrow();
    w.signTransaction = async () => {
      throw Error("declined");
    };
    await expect(signServicePayment(w, preview, () => {})).rejects.toThrow("declined");
    expect(loadServicePending(store)?.signature).toBe(p.signature);
  });
});
it("stale cleanup cannot remove another payment and malformed pending signatures fail closed", async () => {
  const f = fixture();
  const { clearServicePending } = await import("../lib/service-customer");
  const preview: PaymentPreview = {
    invoice: f.i,
    manifestHash: serviceHash(f.m),
    transaction: f.tx.serialize().toString("base64"),
    networkFeeLamports: 5000,
    rentLamports: 0,
    expiresAt: Date.now() + 45000,
    lastValidBlockHeight: 500,
  };
  const w = {
    publicKey: f.payer.publicKey,
    signTransaction: async (v: VersionedTransaction) => {
      const tx = Transaction.from(v.serialize());
      tx.partialSign(f.payer);
      return tx;
    },
  } as unknown as TradeWallet;
  const p = await signServicePayment(w, preview, () => {}),
    data = new Map<string, string>(),
    store = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        data.set(k, v);
      },
      removeItem: (k: string) => {
        data.delete(k);
      },
    };
  persistServicePending(store, p);
  expect(clearServicePending(store, "stale-other-signature")).toBe(false);
  expect(loadServicePending(store)?.signature).toBe(p.signature);
  expect(clearServicePending(store, p.signature)).toBe(true);
  expect(loadServicePending(store)).toBeNull();
});
it("confirmation never declares expiry from caller height alone while the signed blockhash remains valid", async () => {
  const f = fixture();
  const { servicePaymentStatus } = await import("../lib/service-payment.server");
  const { MAINNET_GENESIS } = await import("../lib/mainnet-trade");
  const c = {
    getGenesisHash: async () => MAINNET_GENESIS,
    getSignatureStatuses: async () => ({ value: [null] }),
    getBlockHeight: async () => 99999,
    isBlockhashValid: async () => ({ value: true }),
  } as unknown as import("@solana/web3.js").Connection;
  expect(
    (await servicePaymentStatus(f.e.signature, 1, f.tx.serialize().toString("base64"), c)).state,
  ).toBe("pending");
  c.isBlockhashValid = async () => ({ context: { slot: 1 }, value: false });
  expect(
    (await servicePaymentStatus(f.e.signature, 1, f.tx.serialize().toString("base64"), c)).state,
  ).toBe("expired");
});
describe("payment server boundary binds only signed manifest + invoice (simulated)", () => {
  it("bindPaymentInvoice verifies provider signature and every manifest/payment field independently", async () => {
    const f = fixture();
    const { bindPaymentInvoice } = await import("../lib/service-wire");
    expect(bindPaymentInvoice(f.i, f.m)).toEqual(f.i);
    const { signature: _s, ...body } = f.i;
    const resign = (o: object) => signService({ ...body, ...o }, f.provider.sigSk);
    for (const o of [
      { payout: Keypair.generate().publicKey.toBase58() },
      { feeAtoms: "1" },
      { manifestHash: "0".repeat(64) },
      { reference: "1".repeat(64) },
      { requestId: "2".repeat(32) },
      { payer: f.m.payout },
      { expiresAt: f.i.issuedAt + 600001 },
      { expiresAt: f.m.expiresAt + 1 },
      { issuedAt: Date.now() + 60000 },
    ])
      expect(() => bindPaymentInvoice(resign(o), f.m), JSON.stringify(o)).toThrow();
    expect(() => bindPaymentInvoice({ ...f.i, feeAtoms: "1" }, f.m)).toThrow(/signature/);
    const eve = createIdentity("Eve");
    expect(() => bindPaymentInvoice(signService(body, eve.sigSk), f.m)).toThrow(/signature/);
    expect(() => bindPaymentInvoice(f.i, f.m, f.i.expiresAt)).toThrow(/expired/);
  });
  it("checkedPayment needs no ServiceRequest or plaintext terms", async () => {
    const f = fixture();
    const { checkedPayment } = await import("../lib/service-payment.server");
    const out = checkedPayment({ manifest: f.m, invoice: f.i });
    expect(out.i).toEqual(f.i);
    expect(Object.keys(out)).toEqual(["m", "i"]);
  });
  it("payment server function input is strict and rejects a full request or terms", async () => {
    const { z } = await import("zod");
    const { serviceManifestSchema, serviceInvoiceSchema } = await import("../lib/service-wire");
    const src = await readFile("src/lib/service-payment.functions.ts", "utf8");
    expect(src).not.toMatch(/serviceRequestSchema|request:/);
    const input = z
      .object({ manifest: serviceManifestSchema, invoice: serviceInvoiceSchema })
      .strict();
    const f = fixture();
    expect(() => input.parse({ manifest: f.m, invoice: f.i, request: f.r })).toThrow();
    expect(() => input.parse({ manifest: f.m, invoice: f.i, terms: f.r.terms })).toThrow();
  });
  it("classifies exact finalized late payment as late, timely as timely, invalid as unverified", async () => {
    const f = fixture();
    const { classifyPaymentEvidence } = await import("../lib/service-payment");
    expect(classifyPaymentEvidence(f.e, f.i, f.e.signature)).toBe("timely");
    const late = { ...f.e, blockTime: Math.ceil(f.i.expiresAt / 1000) + 30 };
    expect(classifyPaymentEvidence(late, f.i, f.e.signature)).toBe("late");
    expect(() => verifyPaymentEvidence(late, f.i, f.e.signature)).toThrow(/refund/);
    expect(() =>
      classifyPaymentEvidence({ ...late, finalized: false }, f.i, f.e.signature),
    ).toThrow(/not finalized/);
    expect(() =>
      classifyPaymentEvidence(
        { ...late, post: late.post.map((b) => ({ ...b, mint: "x" })) },
        f.i,
        f.e.signature,
      ),
    ).toThrow();
  });
  it("a timely payment proof submitted after invoice expiry stays bindable", () => {
    const f = fixture();
    const { signature: _s, ...rest } = f.i;
    void rest;
    const proof = {
      kind: "hax_service_payment_v1" as const,
      customer: f.i.customer,
      provider: f.i.provider,
      jobId: f.i.jobId,
      service: f.i.service,
      manifestHash: f.i.manifestHash,
      termsHash: f.i.termsHash,
      feeAtoms: f.i.feeAtoms,
      invoiceHash: serviceHash(f.i),
      signature: f.e.signature,
      submittedAt: f.i.expiresAt + 3600000,
    };
    expect(bindProof(proof, f.i).submittedAt).toBe(proof.submittedAt);
    expect(() => bindProof({ ...proof, submittedAt: f.i.issuedAt - 60000 }, f.i)).toThrow();
  });
});
describe("service payment wallet return interoperability (simulated, unfunded keys)", () => {
  const setup = () => {
    const f = fixture();
    const unsignedTx = decodeTransaction(
      f.tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"),
    );
    unsignedTx.signatures = [];
    const preview: PaymentPreview = {
      invoice: f.i,
      manifestHash: serviceHash(f.m),
      transaction: unsignedTx
        .serialize({ requireAllSignatures: false, verifySignatures: false })
        .toString("base64"),
      networkFeeLamports: 5000,
      rentLamports: 2000000,
      expiresAt: Date.now() + 45000,
      lastValidBlockHeight: 500,
    };
    const wallet = (signTransaction: (tx: Transaction) => unknown) =>
      ({
        publicKey: f.payer.publicKey,
        signTransaction: async (v: VersionedTransaction) =>
          signTransaction(Transaction.from(v.serialize())),
      }) as unknown as TradeWallet;
    return { f, preview, wallet };
  };
  /** What a wallet built on another web3.js/Buffer copy hands back: plain Uint8Array everywhere. */
  const foreign = (tx: Transaction) => ({
    signature: null,
    serializeMessage: () => Uint8Array.from(tx.serializeMessage()),
    serialize: () => Uint8Array.from(tx.serialize()),
    verifySignatures: () => {
      throw Error("foreign verification must not be trusted");
    },
  });
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      return e instanceof WalletSignError ? e.code : `other: ${String(e)}`;
    }
    return "accepted";
  };

  it("accepts a valid signature returned as plain Uint8Array bytes from another library", async () => {
    const { f, preview, wallet } = setup();
    const plain = Uint8Array.from(f.tx.serializeMessage());
    // the live failure: Uint8Array.toString ignores the encoding, so the old comparison could never match
    expect((plain as unknown as { toString(e: string): string }).toString("base64")).not.toBe(
      f.tx.serializeMessage().toString("base64"),
    );
    const viaObject = await signServicePayment(
      wallet((tx) => {
        tx.partialSign(f.payer);
        return foreign(tx);
      }),
      preview,
      () => {},
    );
    const viaBytes = await signServicePayment(
      wallet((tx) => {
        tx.partialSign(f.payer);
        return Uint8Array.from(tx.serialize());
      }),
      preview,
      () => {},
    );
    expect(viaObject.signedTransaction).toBe(f.tx.serialize().toString("base64"));
    expect(viaBytes.signedTransaction).toBe(viaObject.signedTransaction);
    expect(viaObject.signature).toBe(signatureText(f.tx.signature!));
    const data = new Map<string, string>(),
      store = {
        getItem: (k: string) => data.get(k) ?? null,
        setItem: (k: string, v: string) => void data.set(k, v),
      };
    persistServicePending(store, viaObject);
    expect(loadServicePending(store)?.signature).toBe(viaObject.signature);
  });

  it("rejects every changed message, even validly signed and within the fee cap", async () => {
    const { f, preview, wallet } = setup();
    const changes: Record<string, (tx: Transaction) => void> = {
      blockhash: (tx) => {
        tx.recentBlockhash = Keypair.generate().publicKey.toBase58();
      },
      "priority fee within cap": (tx) => {
        const n = tx.instructions.findIndex(
          (ix) => ix.programId.equals(ComputeBudgetProgram.programId) && ix.data[0] === 3,
        );
        const lower = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 });
        if (n < 0) tx.instructions.unshift(lower);
        else tx.instructions[n] = lower;
      },
      "compute limit": (tx) => {
        tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 199999 }));
      },
      amount: (tx) => {
        const ix = tx.instructions.find((ix) => ix.data.length === 10 && ix.data[0] === 12)!;
        ix.data = Buffer.from(ix.data);
        ix.data.writeBigUInt64LE(100001n, 1);
      },
      recipient: (tx) => {
        const ix = tx.instructions.find((ix) => ix.data.length === 10 && ix.data[0] === 12)!;
        ix.keys[2]!.pubkey = Keypair.generate().publicKey;
      },
      memo: (tx) => {
        const ix = tx.instructions.find((ix) => ix.programId.toBase58().startsWith("Memo"))!;
        ix.data = Buffer.from("x".repeat(ix.data.length));
      },
      "extra instruction": (tx) => {
        tx.add(
          SystemProgram.transfer({
            fromPubkey: f.payer.publicKey,
            toPubkey: Keypair.generate().publicKey,
            lamports: 1,
          }),
        );
      },
    };
    for (const [name, change] of Object.entries(changes))
      for (const wrap of [foreign, (tx: Transaction) => tx]) {
        const result = await code(
          signServicePayment(
            wallet((tx) => {
              change(tx);
              tx.signatures = [];
              tx.sign(f.payer);
              return wrap(tx);
            }),
            preview,
            () => {},
          ),
        );
        expect(result, name).toBe("message_changed");
      }
    const extra = Keypair.generate();
    expect(
      await code(
        signServicePayment(
          wallet((tx) => {
            tx.add(
              SystemProgram.transfer({
                fromPubkey: extra.publicKey,
                toPubkey: f.payer.publicKey,
                lamports: 1,
              }),
            );
            tx.signatures = [];
            tx.sign(f.payer, extra);
            return foreign(tx);
          }),
          preview,
          () => {},
        ),
      ),
    ).toBe("message_changed");
  });

  it("rejects missing, corrupted and wrong-payer signatures separately from message changes", async () => {
    const { f, preview, wallet } = setup();
    const message = f.tx.serializeMessage(),
      other = Keypair.generate(),
      wire = (sig: Uint8Array) => Uint8Array.from([1, ...sig, ...message]);
    const cases: Record<string, (tx: Transaction) => unknown> = {
      "unsigned own object": (tx) => tx,
      "unsigned bytes": () => wire(new Uint8Array(64)),
      "foreign object refusing to serialize unsigned": (tx) => ({
        serializeMessage: () => Uint8Array.from(tx.serializeMessage()),
        serialize: () => {
          throw Error("Signature verification failed");
        },
      }),
      corrupted: () => {
        const s = Uint8Array.from(f.tx.signature!);
        s[5] = s[5]! ^ 1;
        return wire(s);
      },
      "another account signed the same message": () =>
        wire(ed25519.sign(message, other.secretKey.slice(0, 32))),
      nothing: () => null,
      "not a transaction": () => ({ ok: true }),
    };
    for (const [name, make] of Object.entries(cases))
      expect(await code(signServicePayment(wallet(make), preview, () => {})), name).toBe(
        "invalid_signature",
      );
    // a foreign object that hides a changed message behind a serialize failure is still a message change
    expect(
      await code(
        signServicePayment(
          wallet(() => ({
            serializeMessage: () => Uint8Array.from([...message.subarray(0, -1), 0]),
            serialize: () => {
              throw Error("no");
            },
          })),
          preview,
          () => {},
        ),
      ),
    ).toBe("message_changed");
  });

  /** A provider that signs exactly the object it is given, like a wallet's documented signTransaction. */
  const provider = (f: { payer: Keypair }, sign: (v: VersionedTransaction) => unknown) =>
    ({
      publicKey: f.payer.publicKey,
      signTransaction: async (v: VersionedTransaction) => sign(v),
    }) as unknown as TradeWallet;
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      if (e instanceof WalletSignError) return e;
      throw e;
    }
    throw Error("accepted");
  };

  it("hands the wallet the reviewed legacy message frozen in a versioned wrapper and accepts its signature", async () => {
    const { f, preview } = setup();
    const reviewed = f.tx.serializeMessage(),
      seen: VersionedTransaction[] = [];
    for (const back of [
      (v: VersionedTransaction) => v,
      (v: VersionedTransaction) => Uint8Array.from(v.serialize()),
      (v: VersionedTransaction) => ({ serialize: () => Uint8Array.from(v.serialize()) }),
    ]) {
      const p = await signServicePayment(
        provider(f, (v) => {
          seen.push(v);
          expect(v).toBeInstanceOf(VersionedTransaction);
          expect(v.version).toBe("legacy");
          // byte-identical to the preview before any wallet code runs; legacy wire, unsigned
          expect(Buffer.from(v.message.serialize()).equals(reviewed)).toBe(true);
          expect(v.message.serialize()[0]! & 0x80).toBe(0);
          expect(Buffer.from(v.serialize()).subarray(65).equals(reviewed)).toBe(true);
          expect(v.signatures).toHaveLength(1);
          expect(v.signatures[0]!.every((b) => b === 0)).toBe(true);
          v.sign([f.payer]);
          return back(v);
        }),
        preview,
        () => {},
      );
      expect(p.signedTransaction).toBe(f.tx.serialize().toString("base64"));
      expect(p.signature).toBe(signatureText(f.tx.signature!));
    }
    expect(seen).toHaveLength(3);
    expect(() => frozenForWallet(Buffer.from([2, ...reviewed.subarray(1)]))).toThrow("frozen");
    expect(() => frozenForWallet(Buffer.from([0x80, ...reviewed]))).toThrow("frozen");
    expect(() => frozenForWallet(reviewed.subarray(0, 40))).toThrow("frozen");
  });

  it("still rejects a wallet that really changes blockhash, fee, layout or version, naming the difference without identifiers", async () => {
    const { f, preview } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rebuilt = (change: (tx: Transaction) => void) => (v: VersionedTransaction) => {
      const tx = Transaction.from(v.serialize());
      change(tx);
      const out = new VersionedTransaction(tx.compileMessage());
      out.sign([f.payer]);
      return out;
    };
    const cases: [string, (v: VersionedTransaction) => unknown, string[]][] = [
      [
        "blockhash",
        rebuilt((tx) => {
          tx.recentBlockhash = Keypair.generate().publicKey.toBase58();
        }),
        ["blockhash"],
      ],
      [
        "added priority fee",
        rebuilt((tx) => {
          tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1 }));
        }),
        ["fee"],
      ],
      [
        "blockhash and compute limit",
        rebuilt((tx) => {
          tx.recentBlockhash = Keypair.generate().publicKey.toBase58();
          tx.instructions.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: 199999 }));
        }),
        ["blockhash", "fee"],
      ],
      [
        "amount",
        rebuilt((tx) => {
          const ix = tx.instructions.find((ix) => ix.data.length === 10 && ix.data[0] === 12)!;
          ix.data = Buffer.from(ix.data);
          ix.data.writeBigUInt64LE(100001n, 1);
        }),
        ["instructions"],
      ],
      [
        "extra signer",
        (v) => {
          const tx = Transaction.from(v.serialize()),
            extra = Keypair.generate();
          tx.add(
            SystemProgram.transfer({
              fromPubkey: extra.publicKey,
              toPubkey: f.payer.publicKey,
              lamports: 1,
            }),
          );
          const out = new VersionedTransaction(tx.compileMessage());
          out.sign([f.payer, extra]);
          return out;
        },
        ["signer", "instructions"],
      ],
      [
        "same instructions, different account order",
        (v) => {
          const m = v.message as Message,
            n = m.accountKeys.length;
          expect(m.header.numReadonlyUnsignedAccounts).toBeGreaterThanOrEqual(2);
          const keys = [...m.accountKeys];
          [keys[n - 1], keys[n - 2]] = [keys[n - 2]!, keys[n - 1]!];
          const swap = (i: number) => (i === n - 1 ? n - 2 : i === n - 2 ? n - 1 : i);
          const out = new VersionedTransaction(
            new Message({
              header: m.header,
              accountKeys: keys,
              recentBlockhash: m.recentBlockhash,
              instructions: m.instructions.map((ix) => ({
                programIdIndex: swap(ix.programIdIndex),
                accounts: ix.accounts.map(swap),
                data: ix.data,
              })),
            }),
          );
          out.sign([f.payer]);
          return out;
        },
        ["layout"],
      ],
      [
        "v0 migration",
        (v) => {
          const m = v.message as Message;
          const out = new VersionedTransaction(
            new MessageV0({
              header: m.header,
              staticAccountKeys: m.accountKeys,
              recentBlockhash: m.recentBlockhash,
              compiledInstructions: m.compiledInstructions,
              addressTableLookups: [],
            }),
          );
          out.sign([f.payer]);
          return out;
        },
        ["version"],
      ],
      ["garbage bytes", () => new Uint8Array(300).fill(7), ["malformed"]],
      ["truncated wire", (v) => (v.sign([f.payer]), v.serialize().subarray(0, 120)), ["malformed"]],
      ["empty bytes", () => new Uint8Array(0), ["malformed"]],
    ];
    const secrets = [f.payer.publicKey.toBase58(), signatureText(f.tx.signature!), preview.transaction];
    for (const [name, sign, reasons] of cases) {
      for (const wrap of [
        (x: unknown) => x,
        (x: unknown) =>
          x instanceof VersionedTransaction ? Uint8Array.from(x.serialize()) : x,
      ]) {
        const e = await refusal(
          signServicePayment(provider(f, (v) => wrap(sign(v))), preview, () => {}),
        );
        expect(e.code, name).toBe("message_changed");
        expect([...e.reasons], name).toEqual(reasons);
        expect(e.message, name).toContain("Nothing was submitted");
        // fee advice only when a compute-budget difference was actually identified
        expect(e.message.includes("fee edits"), name).toBe(reasons.includes("fee"));
        for (const secret of secrets) expect(e.message, name).not.toContain(secret);
      }
    }
    expect(warn).toHaveBeenCalled();
    for (const [line] of warn.mock.calls) {
      expect(String(line)).toMatch(/^\[hax\] wallet return refused: [a-z_]+ \([a-z, ]*\)$/);
    }
    warn.mockRestore();
  });

  it("recovers the reviewed wire from a re-encoding wallet object only when the payer signature is over the exact reviewed message", async () => {
    const { f, preview } = setup();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const reviewed = f.tx.serializeMessage(),
      exact = f.tx.serialize().toString("base64");
    /** A foreign object whose serialization re-encodes the message (different blockhash bytes here). */
    const reencoding = (sig: Uint8Array, shape: "wire" | "signatures" | "legacy") => {
      const other = Buffer.from(reviewed);
      other[other.length - 40] = other[other.length - 40]! ^ 0xff;
      const moved = Transaction.from(Buffer.from([1, ...new Uint8Array(64), ...reviewed]));
      moved.recentBlockhash = Keypair.generate().publicKey.toBase58();
      const message = Uint8Array.from(moved.serializeMessage());
      if (shape === "wire")
        return { serialize: () => Uint8Array.from([1, ...sig, ...message]) };
      if (shape === "signatures")
        return {
          signatures: [Uint8Array.from(sig)],
          message: { serialize: () => message },
          serialize: () => {
            throw Error("refuses");
          },
        };
      return {
        signature: Uint8Array.from(sig),
        signatures: [{ publicKey: f.payer.publicKey, signature: Uint8Array.from(sig) }],
        serializeMessage: () => message,
        serialize: () => {
          throw Error("refuses");
        },
      };
    };
    for (const shape of ["wire", "signatures", "legacy"] as const) {
      // signed the exact frozen bytes, then the object re-encoded: the reviewed wire is rebuilt
      const p = await signServicePayment(
        provider(f, (v) => {
          v.sign([f.payer]);
          return reencoding(v.signatures[0]!, shape);
        }),
        preview,
        () => {},
      );
      expect(p.signedTransaction, shape).toBe(exact);
      expect(p.signature, shape).toBe(signatureText(f.tx.signature!));
      const tx = Transaction.from(Buffer.from(p.signedTransaction, "base64"));
      expect(tx.serializeMessage().equals(reviewed)).toBe(true);
      expect(tx.verifySignatures()).toBe(true);
      // same object, but the signature is over the changed message: never recovered
      const e = await refusal(
        signServicePayment(
          provider(f, () => {
            const moved = reencoding(new Uint8Array(64), shape) as {
              serialize(): Uint8Array;
              serializeMessage?(): Uint8Array;
              message?: { serialize(): Uint8Array };
            };
            const message =
              shape === "wire"
                ? moved.serialize().subarray(65)
                : (moved.serializeMessage?.() ?? moved.message!.serialize());
            return {
              ...reencoding(ed25519.sign(message, f.payer.secretKey.slice(0, 32)), shape),
              ...(shape === "wire"
                ? {
                    serialize: () =>
                      Uint8Array.from([
                        1,
                        ...ed25519.sign(message, f.payer.secretKey.slice(0, 32)),
                        ...message,
                      ]),
                  }
                : { serializeMessage: () => message, message: { serialize: () => message } }),
            };
          }),
          preview,
          () => {},
        ),
      );
      expect(e.code, shape).toBe("message_changed");
      expect([...e.reasons], shape).toEqual(["blockhash"]);
      // another account signing the exact reviewed message is not the payer
      const stranger = Keypair.generate();
      const s = await refusal(
        signServicePayment(
          provider(f, () =>
            reencoding(ed25519.sign(reviewed, stranger.secretKey.slice(0, 32)), shape),
          ),
          preview,
          () => {},
        ),
      );
      expect(s.code, shape).toBe("message_changed");
    }
    // exact message returned with a signature that is not over it
    const bad = await refusal(
      signServicePayment(
        provider(f, (v) => {
          v.signatures[0] = ed25519.sign(Buffer.from("other"), f.payer.secretKey.slice(0, 32));
          return v;
        }),
        preview,
        () => {},
      ),
    );
    expect(bad.code).toBe("invalid_signature");
    expect([...bad.reasons]).toEqual(["signature"]);
    const none = await refusal(signServicePayment(provider(f, (v) => v), preview, () => {}));
    expect([...none.reasons]).toEqual(["unsigned"]);
    vi.restoreAllMocks();
  });

  it("keeps guard, expiry and wallet-account protections around a cross-library return", async () => {
    const { f, preview, wallet } = setup();
    const sign = vi.fn((tx: Transaction) => {
        tx.partialSign(f.payer);
        return foreign(tx);
      }),
      w = wallet(sign);
    await expect(
      signServicePayment(w, preview, () => {
        throw Error("unapproved");
      }),
    ).rejects.toThrow("unapproved");
    await expect(signServicePayment(w, { ...preview, expiresAt: 0 }, () => {})).rejects.toThrow(
      "expired",
    );
    await expect(
      signServicePayment(
        { ...w, publicKey: Keypair.generate().publicKey } as TradeWallet,
        preview,
        () => {},
      ),
    ).rejects.toThrow("Wallet changed");
    expect(sign).not.toHaveBeenCalled();
    let checks = 0;
    await expect(
      signServicePayment(w, preview, () => {
        if (++checks === 2) throw Error("changed during approval");
      }),
    ).rejects.toThrow("changed during approval");
    const late = { ...preview, expiresAt: Date.now() + 50 };
    await expect(
      signServicePayment(
        wallet(async (tx) => {
          await new Promise((r) => setTimeout(r, 80));
          tx.partialSign(f.payer);
          return foreign(tx);
        }),
        late,
        () => {},
      ),
    ).rejects.toThrow("expired");
  });
});
