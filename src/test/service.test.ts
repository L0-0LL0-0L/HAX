// @vitest-environment node
// All on-chain payment evidence below is SIMULATED, using disposable unfunded fixture keys.
import { readFile } from "node:fs/promises";
import { beforeAll, describe, it, expect, vi } from "vitest";
import {
  Keypair,
  Transaction,
  SystemProgram,
  ComputeBudgetProgram,
} from "@solana/web3.js";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import {
  setKem,
  createIdentity,
  signCard,
  verifyCard,
  seal,
  open,
} from "../lib/hax-crypto";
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
import {
  associatedAddress,
  decodeTransaction,
  signatureText,
} from "../lib/mainnet-trade";
import {
  signServicePayment,
  persistServicePending,
  loadServicePending,
} from "../lib/service-customer";
import type { TradeWallet } from "../lib/trade-wallet";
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
    src = keys.indexOf(
      associatedAddress(payer.publicKey, SERVICE_USDC).toBase58(),
    ),
    dst = keys.indexOf(
      associatedAddress(payee.publicKey, SERVICE_USDC).toBase58(),
    );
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
    expect(open(f.provider, f.request, signCard(f.customer))).toEqual(
      serviceText(f.r),
    );
    expect(() =>
      open(f.provider, f.request, signCard(createIdentity("Eve"))),
    ).toThrow();
    expect(() =>
      verifyServiceManifest({ ...f.m, feeAtoms: "1" }, verifyCard),
    ).toThrow();
    expect(() =>
      verifyServiceManifest(
        { ...f.m, payout: Keypair.generate().publicKey.toBase58() },
        verifyCard,
      ),
    ).toThrow();
    expect(() =>
      bindRequest({ ...f.r, terms: { ...f.r.terms, amountAtoms: "1" } }, f.m),
    ).toThrow();
    expect(() =>
      bindInvoice({ ...f.i, feeAtoms: "1" }, f.r, f.m, f.request.id),
    ).toThrow();
  });
  it("rejects stale manifest/invoice, wrong service limits, unbound proof replay across job/customer", () => {
    const f = fixture();
    expect(() =>
      verifyServiceManifest(f.m, verifyCard, f.m.expiresAt),
    ).toThrow();
    expect(() =>
      bindInvoice(f.i, f.r, f.m, f.request.id, f.i.expiresAt),
    ).toThrow();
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
    expect(() =>
      bindProof({ ...proof, customer: createIdentity("Other").id }, f.i),
    ).toThrow();
    expect(
      bindProof({ ...proof, submittedAt: f.i.expiresAt + 1 }, f.i).signature,
    ).toBe(f.e.signature);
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
        post: f.e.post.map((b) => ({
          ...b,
          uiTokenAmount: { amount: "1", decimals: 6 },
        })),
      },
    ])
      expect(() => verifyPaymentEvidence(e, f.i, f.e.signature)).toThrow();
    const tx = decodeTransaction(f.tx.serialize().toString("base64"));
    tx.instructions[1]!.data.writeBigUInt64LE(1n, 1);
    expect(() => validateServicePayment(tx, f.i)).toThrow();
    expect(() =>
      validateServicePayment(f.tx, {
        ...f.i,
        payout: Keypair.generate().publicKey.toBase58(),
      }),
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
    expect(
      limitsPass(f.r.terms, { ...q, priceImpactPct: "0.500000000000000001" }),
    ).toBe(false);
    expect(limitsPass(f.r.terms, { ...q, minOutAtoms: "499999" })).toBe(false);
    expect(limitsPass(f.r.terms, { ...q, feeEstimateAtoms: "10001" })).toBe(
      false,
    );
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
    const sign = vi.fn(async (tx: Transaction) => {
        tx.partialSign(f.payer);
        return tx;
      }),
      w = {
        publicKey: f.payer.publicKey,
        signTransaction: sign,
      } as unknown as TradeWallet;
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
    expect(loadServicePending(store)?.signedTransaction).toBe(
      p.signedTransaction,
    );
    await expect(
      signServicePayment(w, { ...preview, expiresAt: 0 }, () => {}),
    ).rejects.toThrow();
    w.signTransaction = async () => {
      throw Error("declined");
    };
    await expect(signServicePayment(w, preview, () => {})).rejects.toThrow(
      "declined",
    );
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
    signTransaction: async (tx: Transaction) => {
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
  const { servicePaymentStatus } = await import(
    "../lib/service-payment.server"
  );
  const { MAINNET_GENESIS } = await import("../lib/mainnet-trade");
  const c = {
    getGenesisHash: async () => MAINNET_GENESIS,
    getSignatureStatuses: async () => ({ value: [null] }),
    getBlockHeight: async () => 99999,
    isBlockhashValid: async () => ({ value: true }),
  } as unknown as import("@solana/web3.js").Connection;
  expect(
    (
      await servicePaymentStatus(
        f.e.signature,
        1,
        f.tx.serialize().toString("base64"),
        c,
      )
    ).state,
  ).toBe("pending");
  c.isBlockhashValid = async () => ({ context: { slot: 1 }, value: false });
  expect(
    (
      await servicePaymentStatus(
        f.e.signature,
        1,
        f.tx.serialize().toString("base64"),
        c,
      )
    ).state,
  ).toBe("expired");
});
it("payment preparation verifies the signed invoice without receiving private trade terms", async () => {
  const f = fixture();
  const { checkedPayment } = await import("../lib/service-payment.server");
  expect(checkedPayment({ manifest: f.m, invoice: f.i }).i).toEqual(f.i);
  const resign = (patch: Partial<typeof f.i>) => {
    const { signature, ...body } = f.i;
    return signService({ ...body, ...patch }, f.provider.sigSk);
  };
  for (const invoice of [
    resign({ feeAtoms: "1" }),
    resign({ payout: f.i.payer }),
    resign({ manifestHash: "0".repeat(64) }),
    resign({ reference: "0".repeat(64) }),
  ])
    expect(() => checkedPayment({ manifest: f.m, invoice })).toThrow();
});
it("late exact finalized transfers are classified for refunds, invalid transfers are not", async () => {
  const f = fixture();
  const { classifyPaymentEvidence } = await import("../lib/service-payment");
  const late = { ...f.e, blockTime: Math.ceil(f.i.expiresAt / 1000) + 1 };
  expect(classifyPaymentEvidence(f.e, f.i, f.e.signature)).toBe("timely");
  expect(classifyPaymentEvidence(late, f.i, f.e.signature)).toBe("late");
  expect(() =>
    classifyPaymentEvidence({ ...late, finalized: false }, f.i, f.e.signature),
  ).toThrow();
  expect(() =>
    classifyPaymentEvidence({ ...late, post: [] }, f.i, f.e.signature),
  ).toThrow();
});
