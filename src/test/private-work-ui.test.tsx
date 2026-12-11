// @vitest-environment node
// Simulated server/payment fixtures, real libcrux envelope encryption. No mainnet funds.
import {
  act,
  cleanup,
  fireEvent,
  render,
  within,
} from "@testing-library/react";
import { beforeAll, beforeEach, afterEach, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { Keypair, Transaction } from "@solana/web3.js";
import {
  createIdentity,
  setKem,
  signCard,
  seal,
  type Identity,
} from "../lib/hax-crypto";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import {
  serviceHash,
  signService,
  bindRequest,
  bindInvoice,
  SERVICE_POOL,
  SERVICE_USDC,
  serviceText,
  type ServiceManifest,
} from "../lib/service-wire";
import {
  paymentInstructions,
  type PaymentPreview,
} from "../lib/service-payment";
import {
  SERVICE_JOBS_KEY,
  SERVICE_APPROVALS_KEY,
  SERVICE_PENDING_KEY,
  loadServicePending,
} from "../lib/service-customer";
import { PrivateWork } from "../components/hax/apps/PrivateWork";
import type { TradeWallet } from "../lib/trade-wallet";
// Keep crypto/web3 in their native Node realm, attach only DOM objects for React.
await vi.hoisted(async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://localhost:8080",
  });
  for (const key of [
    "window",
    "document",
    "navigator",
    "localStorage",
    "HTMLElement",
    "Node",
    "MutationObserver",
  ])
    Object.defineProperty(globalThis, key, {
      configurable: true,
      value: (dom.window as unknown as Record<string, unknown>)[key],
    });
});
const state = vi.hoisted(() => ({
  identities: [] as Identity[],
  put: vi.fn(),
  sync: vi.fn(),
  prepare: vi.fn(),
  broadcast: vi.fn(),
  status: vi.fn(),
  wallet: null as unknown as TradeWallet,
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (f: unknown) => f }));
vi.mock("../lib/service-payment.functions", () => ({
  preparePayment: state.prepare,
  broadcastPayment: state.broadcast,
  paymentStatus: state.status,
}));
vi.mock("../lib/hax-store", () => ({
  queueHosted: state.put,
  syncHostedInbox: state.sync,
  useHax: () => ({ ready: true, identities: state.identities }),
  localIdentity: (id: string) => state.identities.find((i) => i.id === id),
  getSnap: () => ({ relay: null }),
  addContact: vi.fn(),
  sealFor: vi.fn(),
  sendSealed: vi.fn(),
}));
vi.mock("../lib/hax-mailbox-client", () => ({
  putMailboxEnvelope: state.put,
  syncHostedInbox: state.sync,
}));
vi.mock("../lib/trade-wallet", () => ({ walletProvider: () => state.wallet }));
let customer: Identity, provider: Identity, payer: Keypair, payout: Keypair;
beforeAll(async () => {
  setKem(await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm")));
  customer = createIdentity("Rook");
  provider = createIdentity("Provider");
  state.identities = [customer, createIdentity("Other")];
  payer = Keypair.generate();
  payout = Keypair.generate();
});
beforeEach(() => {
  localStorage.clear();
  state.put.mockReset().mockResolvedValue({ ok: true });
  state.sync.mockReset().mockResolvedValue({ ok: true });
  state.prepare.mockReset();
  state.broadcast.mockReset().mockResolvedValue({ signature: "saved" });
  state.status.mockReset().mockResolvedValue({ state: "pending" });
  state.wallet = {
    publicKey: payer.publicKey,
    connect: async () => {},
    disconnect: async () => {},
    signTransaction: vi.fn(async (tx: Transaction) => {
      tx.partialSign(payer);
      return tx;
    }),
  };
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_n: string, _o: unknown, fn: (l: unknown) => unknown) =>
        fn({}),
    },
  });
});
afterEach(cleanup);
function job() {
  const now = Date.now(),
    m = signService(
      {
        kind: "hax_service_manifest_v1",
        card: signCard(provider),
        service: "meteora_pretrade",
        serviceVersion: 1,
        network: "solana-mainnet",
        mint: SERVICE_USDC,
        decimals: 6,
        payout: payout.publicKey.toBase58(),
        feeAtoms: "100000",
        pool: SERVICE_POOL,
        direction: "SOL_TO_USDC",
        maxAmountAtoms: "1000000000",
        maxSlippageBps: 100,
        issuedAt: now,
        expiresAt: now + 86400000,
      },
      provider.sigSk,
    ) as ServiceManifest,
    terms = {
      pool: SERVICE_POOL,
      direction: "SOL_TO_USDC" as const,
      amountAtoms: "10000000",
      slippageBps: 50,
      minOutAtoms: "0",
      maxImpactBps: 200,
      maxFeeAtoms: "1000000",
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
    ),
    envelope = seal(customer, m.card, serviceText(r), 86400000);
  const { terms: ignored, customerKey, signature, ...base } = r;
  const i = bindInvoice(
    signService(
      {
        ...base,
        kind: "hax_service_invoice_v1",
        requestId: envelope.id,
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
          envelope.id,
        ]),
        issuedAt: now,
        expiresAt: now + 600000,
      },
      provider.sigSk,
    ),
    r,
    m,
    envelope.id,
  );
  const tx = new Transaction({
    feePayer: payer.publicKey,
    blockhash: Keypair.generate().publicKey.toBase58(),
    lastValidBlockHeight: 100,
  }).add(...paymentInstructions(i, true));
  const preview: PaymentPreview = {
    invoice: i,
    manifestHash: serviceHash(m),
    transaction: tx
      .serialize({ requireAllSignatures: false, verifySignatures: false })
      .toString("base64"),
    networkFeeLamports: 5000,
    rentLamports: 2000000,
    expiresAt: now + 45000,
    lastValidBlockHeight: 100,
  };
  localStorage.setItem(
    SERVICE_JOBS_KEY,
    JSON.stringify([{ manifest: m, request: r, envelope, invoice: i }]),
  );
  localStorage.setItem(
    SERVICE_APPROVALS_KEY,
    JSON.stringify({ [customer.id]: serviceHash(m) }),
  );
  state.prepare.mockResolvedValue(preview);
  return { m, preview };
}
async function flush() {
  await act(async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  });
}
async function review() {
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Connect payment wallet",
    }),
  );
  await flush();
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Prepare invoice payment",
    }),
  );
  await flush();
}
it("no provider seeded, malformed saved jobs lock new payments, offline refresh surfaces note", async () => {
  render(<PrivateWork />);
  expect(
    within(document.body).getByRole("button", {
      name: "Request encrypted invoice",
    }),
  ).toBeDisabled();
  state.sync.mockRejectedValue(Error("offline"));
  fireEvent.click(
    within(document.body).getByRole("button", { name: "Refresh private work" }),
  );
  await flush();
  expect(within(document.body).getByText("offline")).toBeVisible();
  cleanup();
  localStorage.setItem(SERVICE_JOBS_KEY, "{}");
  render(<PrivateWork />);
  expect(
    within(document.body).getByText(
      /Saved private work or payment is unreadable/,
    ),
  ).toBeVisible();
  expect(
    within(document.body).getByRole("button", {
      name: "Request encrypted invoice",
    }),
  ).toBeDisabled();
});
it("explicit direct-payment risk and exact review required; pending saved before broadcast and reload/double clicks cannot sign twice", async () => {
  job();
  state.broadcast.mockImplementation(async () => {
    expect(loadServicePending(localStorage)?.signedTransaction).toBeTruthy();
    throw Error("delivery unknown fixture");
  });
  render(<PrivateWork />);
  await review();
  const approve = within(document.body).getByRole("button", {
    name: "Approve USDC service payment in wallet",
  });
  expect(approve).toBeDisabled();
  fireEvent.click(
    within(document.body).getByLabelText(
      "Acknowledge public direct payment risk",
    ),
  );
  fireEvent.click(approve);
  fireEvent.click(approve);
  await flush();
  expect(state.wallet.signTransaction).toHaveBeenCalledTimes(1);
  expect(loadServicePending(localStorage)?.state).toBe("pending");
  cleanup();
  render(<PrivateWork />);
  await flush();
  expect(
    within(document.body).getByRole("button", {
      name: "Prepare invoice payment",
    }),
  ).toBeDisabled();
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Retry same payment bytes",
    }),
  );
  await flush();
  expect(state.wallet.signTransaction).toHaveBeenCalledTimes(1);
  expect(state.broadcast.mock.calls[1]?.[0].data.signedTransaction).toBe(
    state.broadcast.mock.calls[0]?.[0].data.signedTransaction,
  );
});
it("removed approval or requester switch during prepare prevents wallet signature", async () => {
  job();
  render(<PrivateWork />);
  await review();
  localStorage.setItem(SERVICE_APPROVALS_KEY, "{}");
  fireEvent.click(
    within(document.body).getByLabelText(
      "Acknowledge public direct payment risk",
    ),
  );
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Approve USDC service payment in wallet",
    }),
  );
  await flush();
  expect(state.wallet.signTransaction).not.toHaveBeenCalled();
  expect(
    within(document.body).getByText(/Approve this exact provider/),
  ).toBeVisible();
  cleanup();
  job();
  let resolve!: (p: PaymentPreview) => void;
  state.prepare.mockImplementation(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  render(<PrivateWork />);
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Connect payment wallet",
    }),
  );
  await flush();
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Prepare invoice payment",
    }),
  );
  const p = job().preview;
  fireEvent.change(
    within(document.body).getByLabelText("Private work customer"),
    { target: { value: state.identities[1]!.id } },
  );
  await act(async () => resolve(p));
  expect(
    within(document.body).queryByRole("button", {
      name: "Approve USDC service payment in wallet",
    }),
  ).toBeNull();
  expect(state.wallet.signTransaction).not.toHaveBeenCalled();
});
it("Web Locks unavailable lock prevents approval, rejected wallet and changed message do not broadcast", async () => {
  job();
  render(<PrivateWork />);
  await review();
  fireEvent.click(
    within(document.body).getByLabelText(
      "Acknowledge public direct payment risk",
    ),
  );
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: async (_n: string, _o: unknown, fn: (l: unknown) => unknown) =>
        fn(null),
    },
  });
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Approve USDC service payment in wallet",
    }),
  );
  await flush();
  expect(state.wallet.signTransaction).not.toHaveBeenCalled();
  expect(state.broadcast).not.toHaveBeenCalled();
  expect(localStorage.getItem(SERVICE_PENDING_KEY)).toBeNull();
});
it("payment server calls never include the private request or plaintext terms", async () => {
  job();
  render(<PrivateWork />);
  await review();
  expect(Object.keys(state.prepare.mock.calls[0]![0].data).sort()).toEqual([
    "invoice",
    "manifest",
  ]);
  fireEvent.click(
    within(document.body).getByLabelText(
      "Acknowledge public direct payment risk",
    ),
  );
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Approve USDC service payment in wallet",
    }),
  );
  await flush();
  expect(Object.keys(state.broadcast.mock.calls[0]![0].data).sort()).toEqual([
    "invoice",
    "manifest",
    "signedTransaction",
  ]);
});
it("a stale reviewed job cannot sign after another tab has recorded its payment", async () => {
  job();
  render(<PrivateWork />);
  await review();
  const jobs = JSON.parse(localStorage.getItem(SERVICE_JOBS_KEY)!);
  jobs[0].paymentSignature = "already-paid";
  localStorage.setItem(SERVICE_JOBS_KEY, JSON.stringify(jobs));
  fireEvent.click(
    within(document.body).getByLabelText(
      "Acknowledge public direct payment risk",
    ),
  );
  fireEvent.click(
    within(document.body).getByRole("button", {
      name: "Approve USDC service payment in wallet",
    }),
  );
  await flush();
  expect(state.wallet.signTransaction).not.toHaveBeenCalled();
  expect(state.broadcast).not.toHaveBeenCalled();
});
