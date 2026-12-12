// Disposable identities and simulated local outcomes only; no funded transfers.
import { beforeAll, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { Keypair } from "@solana/web3.js";
import { createIdentity, setKem, signCard, seal, type Identity } from "../lib/hax-crypto";
import { instantiateLibcrux } from "../lib/mlkem-libcrux";
import {
  SERVICE_POOL,
  SERVICE_USDC,
  serviceHash,
  serviceText,
  signService,
  type ServiceManifest,
  type ServiceTerms,
} from "../lib/service-wire";
import { approvedService } from "../lib/service-manifest";
import {
  emptyRegistry,
  importProvider,
  approveProvider,
  selectProvider,
  recordCompletion,
  rankProviders,
} from "../lib/service-registry";
import {
  bindServiceProbe,
  bindServiceHealth,
  probeState,
  type SavedProbe,
} from "../lib/service-health";
import {
  loadProviderRegistry,
  saveProviderRegistry,
  approvedFor,
  SERVICE_APPROVALS_KEY,
  SERVICE_JOBS_KEY,
  saveServiceProbe,
  loadServiceProbes,
} from "../lib/service-customer";
let customer: Identity, provider: Identity, other: Identity;
beforeAll(async () => {
  setKem(await instantiateLibcrux(readFileSync("public/wasm/hax_mlkem.wasm")));
  customer = createIdentity("Customer");
  provider = createIdentity("Provider");
  other = createIdentity("Other");
});
function manifest(feeAtoms = "100000", p = provider, now = Date.now()) {
  return signService(
    {
      kind: "hax_service_manifest_v1",
      card: signCard(p),
      service: "meteora_pretrade",
      serviceVersion: 1,
      network: "solana-mainnet",
      mint: SERVICE_USDC,
      decimals: 6,
      payout: Keypair.generate().publicKey.toBase58(),
      feeAtoms,
      pool: SERVICE_POOL,
      direction: "SOL_TO_USDC",
      maxAmountAtoms: "1000000000",
      maxSlippageBps: 100,
      issuedAt: now,
      expiresAt: now + 86400000,
    },
    p.sigSk,
  ) as ServiceManifest;
}
const terms: ServiceTerms = {
  pool: SERVICE_POOL,
  direction: "SOL_TO_USDC" as const,
  amountAtoms: "10000000",
  slippageBps: 50,
  minOutAtoms: "0",
  maxImpactBps: 200,
  maxFeeAtoms: "1000000",
};
it("imports do not approve; changed signed fee/key/manifest is a separate approval and selection sends nothing", () => {
  const a = manifest(),
    b = manifest("200000"),
    c = manifest("100000", other);
  let r = importProvider(emptyRegistry(), a);
  expect(r.entries[0]?.approved).toBe(false);
  expect(() => selectProvider(r, serviceHash(a))).toThrow(/Approve/);
  r = approveProvider(r, serviceHash(a));
  r = selectProvider(r, serviceHash(a));
  r = importProvider(importProvider(r, b), c);
  expect(r.entries.filter((e) => e.approved)).toHaveLength(1);
  expect(r.selected).toBe(serviceHash(a));
  expect(() => approvedService({ ...a, feeAtoms: "2" })).toThrow();
  expect(() => approvedService(manifest("1", provider, Date.now() - 86400001))).toThrow(/expired/);
});
it("integer ranking uses BigInt beyond safe Number, filters constraints and requires fresh health; ties are explicit", () => {
  const now = Date.now(),
    a = manifest("9007199254740993"),
    b = manifest("9007199254740992", other);
  let r = approveProvider(
    approveProvider(importProvider(importProvider(emptyRegistry(), a), b), serviceHash(a)),
    serviceHash(b),
  );
  expect(rankProviders(r, terms, "lowest_fee", approvedService).ranked).toHaveLength(0);
  r = { ...r, entries: r.entries.map((e) => ({ ...e, responsiveAt: now, responseMs: 25 })) };
  expect(rankProviders(r, terms, "lowest_fee", approvedService, now).ranked[0]?.hash).toBe(
    serviceHash(b),
  );
  const tied = rankProviders(r, terms, "fastest", approvedService, now);
  expect(tied.ranked.map((e) => e.entry.manifest.card.id)).toEqual([a.card.id, b.card.id].sort());
  expect(tied.tieRule).toMatch(/Equal scores/);
  expect(() =>
    rankProviders(r, { ...terms, slippageBps: 101 }, "fastest", approvedService, now),
  ).toThrow();
});
it("unsupported sizes/slippage, unapproved/expired and stale health never get recommendations", () => {
  const m = manifest(),
    now = Date.now();
  let r = approveProvider(importProvider(emptyRegistry(), m), serviceHash(m));
  r.entries[0] = { ...r.entries[0]!, responsiveAt: now, responseMs: 1 };
  const limited = { ...m, maxAmountAtoms: "1", maxSlippageBps: 1 };
  const { signature, ...body } = limited;
  const signed = signService(body, provider.sigSk) as ServiceManifest;
  const narrow = approveProvider(importProvider(emptyRegistry(), signed), serviceHash(signed));
  narrow.entries[0] = { ...narrow.entries[0]!, responsiveAt: now };
  expect(
    rankProviders(narrow, terms, "lowest_fee", approvedService, now).unavailable[0]?.unavailable,
  ).toMatch(/constraints/);
  expect(
    rankProviders(r, terms, "reliable", approvedService, now).unavailable[0]?.unavailable,
  ).toMatch(/history/);
  expect(rankProviders(r, terms, "lowest_fee", approvedService, now + 120001).ranked).toHaveLength(
    0,
  );
});
it("delivery observations dedupe by job, failures/refund never count as success, reliability compares actual fractions", () => {
  const a = manifest(),
    b = manifest("1", other),
    now = Date.now();
  let r = approveProvider(
    approveProvider(importProvider(importProvider(emptyRegistry(), a), b), serviceHash(a)),
    serviceHash(b),
  );
  r.entries = r.entries.map((e) => ({ ...e, responsiveAt: now }));
  let e = r.entries[0]!;
  e = recordCompletion(e, { jobId: "a", outcome: "refund_due", receivedAt: now, elapsedMs: 5 });
  e = recordCompletion(e, { jobId: "a", outcome: "delivered", receivedAt: now + 1, elapsedMs: 1 });
  expect(e.observations).toHaveLength(1);
  expect(e.observations[0]?.outcome).toBe("refund_due");
  r.entries[0] = e;
  r.entries[1] = recordCompletion(r.entries[1]!, {
    jobId: "b",
    outcome: "delivered",
    receivedAt: now,
    elapsedMs: 20,
  });
  expect(rankProviders(r, terms, "reliable", approvedService, now).ranked[0]?.hash).toBe(
    serviceHash(b),
  );
  for (let n = 0; n < 80; n++)
    e = recordCompletion(e, {
      jobId: String(n),
      outcome: "failed",
      receivedAt: now + n,
      elapsedMs: 1,
    });
  expect(e.observations).toHaveLength(40);
  const replay = recordCompletion(e, {
    jobId: "a",
    outcome: "delivered",
    receivedAt: now + 10000,
    elapsedMs: 1,
  });
  expect(replay).toBe(e);
});
function probe() {
  const m = manifest(),
    now = Date.now();
  const request = bindServiceProbe(
    signService(
      {
        kind: "hax_service_probe_v1",
        jobId: "a".repeat(32),
        nonce: "b".repeat(32),
        customer: customer.id,
        customerKey: customer.sig,
        provider: provider.id,
        providerKey: provider.sig,
        manifestHash: serviceHash(m),
        service: m.service,
        issuedAt: now,
        expiresAt: now + 60000,
      },
      customer.sigSk,
    ),
    m,
    customer,
  );
  const saved: SavedProbe = {
    manifest: m,
    request,
    envelope: seal(customer, m.card, serviceText(request), 60000),
    dispatchedAt: now,
  };
  const { signature, ...fields } = request;
  return {
    saved,
    response: signService(
      {
        ...fields,
        kind: "hax_service_health_v1" as const,
        requestId: saved.envelope.id,
        respondedAt: now,
      },
      provider.sigSk,
    ),
  };
}
it("signed probes bind nonce, exact manifest and requester/provider keys, deadlines and original ciphertext", () => {
  const { saved, response } = probe();
  expect(bindServiceHealth(response, saved)).toEqual(response);
  expect(probeState(saved)).toBe("checking");
  expect(() => bindServiceHealth({ ...response, nonce: "c".repeat(32) }, saved)).toThrow();
  const { signature, ...fields } = response;
  for (const change of [
    { customer: other.id, customerKey: other.sig },
    { manifestHash: "f".repeat(64) },
    { requestId: "f".repeat(32) },
    { expiresAt: saved.request.expiresAt + 1 },
  ])
    expect(() =>
      bindServiceHealth(signService({ ...fields, ...change }, provider.sigSk), saved),
    ).toThrow();
  expect(() => bindServiceHealth(response, saved, saved.request.expiresAt)).toThrow(/Expired/);
  expect(() => bindServiceProbe(saved.request, saved.manifest, other)).toThrow();
  expect(probeState(saved, saved.request.expiresAt)).toBe("timed out");
});
it("probe reload/retry retains exact bytes and scoped approval revocation retains historical registry", () => {
  const map = new Map<string, string>();
  const store = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
  const { saved } = probe();
  saveServiceProbe(store, customer.id, saved);
  expect(loadServiceProbes(store, customer.id)[0]?.envelope).toEqual(saved.envelope);
  expect(loadServiceProbes(store, other.id)).toHaveLength(0);
  let r = approveProvider(
    importProvider(emptyRegistry(), saved.manifest),
    serviceHash(saved.manifest),
  );
  saveProviderRegistry(store, customer.id, r);
  approvedFor(store, customer.id, saved.manifest);
  r = approveProvider(r, serviceHash(saved.manifest), false);
  saveProviderRegistry(store, customer.id, r);
  expect(() => approvedFor(store, customer.id, saved.manifest)).toThrow(/Approve/);
  expect(loadProviderRegistry(store, customer.id).entries).toHaveLength(1);
  store.setItem(SERVICE_APPROVALS_KEY, JSON.stringify({ [other.id]: serviceHash(saved.manifest) }));
  store.setItem(SERVICE_JOBS_KEY, "[]");
  expect(loadProviderRegistry(store, other.id).entries).toHaveLength(0);
});

