import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { PublicKey } from "@solana/web3.js";
import { getSnap, localIdentity, useHax } from "@/lib/hax-store";
import { open, seal, verifyEnvelope } from "@/lib/hax-crypto";
import { putMailboxEnvelope, syncHostedInbox } from "@/lib/service-transport";
import { approvedService } from "@/lib/service-manifest";
import {
  bindRequest,
  bindInvoice,
  serviceHash,
  signService,
  serviceText,
  SERVICE_POOL,
  type ServiceManifest,
} from "@/lib/service-wire";
import {
  clearServicePending,
  loadServiceJobs,
  saveServiceJob,
  loadServicePending,
  persistServicePending,
  signServicePayment,
  withPrivateWorkLock,
  approvedFor,
  applyServiceReply,
  loadProviderRegistry,
  saveProviderRegistry,
  loadServiceProbes,
  saveServiceProbe,
  observeServiceJob,
  SERVICE_PENDING_KEY,
  type CustomerJob,
  type PendingPayment,
} from "@/lib/service-customer";
import { preparePayment, broadcastPayment, paymentStatus } from "@/lib/service-payment.functions";
import type { PaymentPreview } from "@/lib/service-payment";
import { walletProvider, type TradeWallet } from "@/lib/trade-wallet";
import { WalletSignError } from "@/lib/wallet-signed";
import { displayAtoms } from "@/lib/mainnet-trade";
import { Btn, Section, inputCls } from "../ui";
import {
  emptyRegistry,
  importProvider,
  approveProvider,
  selectProvider,
  rankProviders,
  recordHealth,
  type ServiceRegistry,
  type Preference,
} from "@/lib/service-registry";
import {
  bindServiceProbe,
  bindServiceHealth,
  probeState,
  type SavedProbe,
} from "@/lib/service-health";
import { parseServiceText, type ServiceTerms } from "@/lib/service-wire";
const randomToken = () =>
  [...crypto.getRandomValues(new Uint8Array(16))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
export function PrivateWork() {
  const hax = useHax(),
    prepare = useServerFn(preparePayment),
    broadcast = useServerFn(broadcastPayment),
    status = useServerFn(paymentStatus);
  const [sender, setSender] = useState(""),
    [paste, setPaste] = useState(""),
    [manifest, setManifest] = useState<ServiceManifest | null>(null),
    [registry, setRegistry] = useState<ServiceRegistry>(emptyRegistry),
    [probes, setProbes] = useState<SavedProbe[]>([]),
    [preference, setPreference] = useState<Preference>("lowest_fee"),
    [ranking, setRanking] = useState<ReturnType<typeof rankProviders> | null>(null),
    [jobs, setJobs] = useState<CustomerJob[]>([]),
    [pending, setPending] = useState<PendingPayment | null>(null),
    [preview, setPreview] = useState<PaymentPreview | null>(null),
    [note, setNote] = useState(""),
    [busy, setBusy] = useState(false),
    [broken, setBroken] = useState(false),
    [wallet, setWallet] = useState<TradeWallet | null>(null),
    [walletName, setWalletName] = useState<"Phantom" | "Solflare">("Solflare"),
    [payer, setPayer] = useState(""),
    [risk, setRisk] = useState(false);
  const [amount, setAmount] = useState("10000000"),
    [slippage, setSlippage] = useState("50"),
    [minOut, setMinOut] = useState("0"),
    [impact, setImpact] = useState("200"),
    [feeLimit, setFeeLimit] = useState("1000000");
  const context = useRef({ sender: "", revision: 0 }),
    running = useRef(false);
  const invalidate = () => {
    context.current.revision++;
    setRanking(null);
    setPreview(null);
    setRisk(false);
  };
  useEffect(() => {
    if (!sender && hax.identities[0]) {
      setSender(hax.identities[0].id);
      context.current.sender = hax.identities[0].id;
    }
  }, [hax.identities]);
  const restore = () => {
    try {
      setJobs(loadServiceJobs(localStorage));
      setPending(loadServicePending(localStorage));
      const r = loadProviderRegistry(localStorage, context.current.sender);
      setRegistry(r);
      setManifest(r.entries.find((e) => serviceHash(e.manifest) === r.selected)?.manifest ?? null);
      setProbes(loadServiceProbes(localStorage, context.current.sender));
    } catch {
      setBroken(true);
      setNote(
        "Saved private work or payment is unreadable. Check wallet history; new payments are locked.",
      );
    }
  };
  useEffect(() => {
    restore();
    const changed = () => {
      invalidate();
      restore();
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [sender]);
  useEffect(() => {
    if (!wallet) return;
    const changed = () => {
      invalidate();
      setPayer(wallet.publicKey?.toBase58() ?? "");
    };
    wallet.on?.("accountChanged", changed);
    wallet.on?.("disconnect", changed);
    return () => {
      wallet.removeListener?.("accountChanged", changed);
      wallet.removeListener?.("disconnect", changed);
    };
  }, [wallet]);
  const guard = (id: string, rev: number, m?: ServiceManifest) => {
    if (context.current.sender !== id || context.current.revision !== rev)
      throw Error("Customer or reviewed terms changed. Retry for this customer.");
    if (m) approvedFor(localStorage, id, m);
  };
  async function work(fn: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await withPrivateWorkLock(fn);
    } catch (e) {
      setNote(
        e instanceof Error
          ? e.message
          : "Private work unavailable. Saved jobs and payments retained.",
      );
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  const save = (j: CustomerJob) => {
    saveServiceJob(localStorage, j);
    setJobs(loadServiceJobs(localStorage));
  };
  async function deliver(e: CustomerJob["envelope"]) {
    const r = await putMailboxEnvelope(e);
    if (!r.ok)
      throw Error("Provider mailbox unavailable. Retry the saved request; do not pay again.");
  }
  const storeRegistry = (r: ServiceRegistry) => {
    saveProviderRegistry(localStorage, sender, r);
    setRegistry(r);
  };
  const privateSeal = (
    id: string,
    m: ServiceManifest,
    payload: Parameters<typeof seal>[2],
    ttl: number,
  ) => {
    const i = localIdentity(id);
    if (!i) throw Error("Choose original local customer.");
    return seal(i, m.card, payload, ttl);
  };
  async function checkProvider(hash: string, retry?: SavedProbe) {
    const id = sender,
      rev = context.current.revision;
    const m = loadProviderRegistry(localStorage, id).entries.find(
      (e) => serviceHash(e.manifest) === hash,
    )?.manifest;
    if (!m) throw Error("Import exact provider first.");
    guard(id, rev, m);
    const i = localIdentity(id)!;
    let p = retry;
    if (!p) {
      const now = Date.now();
      const request = bindServiceProbe(
        signService(
          {
            kind: "hax_service_probe_v1",
            jobId: randomToken(),
            nonce: randomToken(),
            customer: id,
            customerKey: i.sig,
            provider: m.card.id,
            providerKey: m.card.sig,
            manifestHash: hash,
            service: m.service,
            issuedAt: now,
            expiresAt: Math.min(now + 60000, m.expiresAt),
          },
          i.sigSk,
        ),
        m,
        i,
      );
      p = {
        manifest: m,
        request,
        envelope: privateSeal(id, m, serviceText(request), request.expiresAt - now),
      };
      saveServiceProbe(localStorage, id, p);
    }
    if (p.request.expiresAt <= Date.now())
      throw Error("Probe timed out. Start a new explicit check.");
    if (p.dispatchedAt === undefined) {
      p.dispatchedAt = Date.now();
      saveServiceProbe(localStorage, id, p);
    }
    guard(id, rev, m);
    await deliver(p.envelope);
    guard(id, rev, m);
    setProbes(loadServiceProbes(localStorage, id));
    setNote(
      "Health probe queued, not a health response. Refresh explicitly; no trade terms or payment sent.",
    );
  }
  async function refresh() {
    const id = sender,
      rev = context.current.revision,
      i = localIdentity(id);
    if (!i) throw Error("Choose a local customer.");
    const r = await syncHostedInbox(i);
    guard(id, rev);
    if (!r.ok) throw Error("Private inbox unavailable. Saved jobs retained; retry refresh.");
    let registry = loadProviderRegistry(localStorage, id);
    for (const p of loadServiceProbes(localStorage, id)) {
      if (p.response) {
        if (p.receivedAt !== undefined && p.dispatchedAt !== undefined)
          registry = {
            ...registry,
            entries: registry.entries.map((entry) =>
              serviceHash(entry.manifest) === p.request.manifestHash
                ? recordHealth(entry, p.request.jobId, p.receivedAt!, p.dispatchedAt!)
                : entry,
            ),
          };
        continue;
      }
      for (const record of Object.values(getSnap().relay?.state.records ?? {})) {
        const e = record.env;
        if (e.from !== p.manifest.card.id || e.fromSig !== p.manifest.card.sig || e.to !== id)
          continue;
        try {
          const raw = parseServiceText(open(i, e, p.manifest.card));
          if (raw.kind !== "hax_service_health_v1" || raw.jobId !== p.request.jobId) continue;
          p.response = bindServiceHealth(raw, p);
          p.receivedAt = Date.now();
          saveServiceProbe(localStorage, id, p);
          registry = {
            ...registry,
            entries: registry.entries.map((entry) =>
              serviceHash(entry.manifest) === p.request.manifestHash
                ? recordHealth(entry, p.request.jobId, p.receivedAt!, p.dispatchedAt!)
                : entry,
            ),
          };
          break;
        } catch {
          /* Uncorrelated or expired health cannot establish availability. */
        }
      }
    }
    for (let j of loadServiceJobs(localStorage).filter((j) => j.request.customer === id)) {
      if (
        !verifyEnvelope(j.envelope) ||
        j.envelope.fromSig !== i.sig ||
        j.envelope.to !== j.manifest.card.id
      )
        throw Error("Original service request binding invalid.");
      for (const record of Object.values(getSnap().relay?.state.records ?? {})) {
        const e = record.env;
        if (e.from !== j.manifest.card.id || e.to !== id || e.fromSig !== j.manifest.card.sig)
          continue;
        try {
          const hadResult = !!j.result;
          j = applyServiceReply(j, open(i, e, j.manifest.card));
          if (!hadResult && j.result) j.receivedAt = Date.now();
        } catch (e) {
          setNote(e instanceof Error ? e.message : "Service reply rejected.");
        }
      }
      save(j);
      registry = observeServiceJob(registry, j, j.receivedAt ?? Date.now());
    }
    saveProviderRegistry(localStorage, id, registry);
    setRegistry(registry);
    setProbes(loadServiceProbes(localStorage, id));
    setNote("Private inbox refreshed. Only authenticated bound service replies are accepted.");
  }
  async function reconcileInner(p: PendingPayment) {
    const id = sender,
      rev = context.current.revision;
    const r = await status({
      data: {
        signature: p.signature,
        lastValidBlockHeight: p.preview.lastValidBlockHeight,
        signedTransaction: p.signedTransaction,
      },
    });
    const current = loadServicePending(localStorage);
    if (current?.signature !== p.signature) return;
    const next = { ...p, state: r.state };
    persistServicePending(localStorage, next);
    setPending(next);
    const j = loadServiceJobs(localStorage).find((j) => j.request.jobId === p.jobId);
    if (!j) throw Error("Original payment job missing. Saved signature retained.");
    if (r.state === "finalized") {
      const i = j.invoice!;
      if (!j.proof) {
        const proof = {
          kind: "hax_service_payment_v1" as const,
          customer: j.request.customer,
          provider: j.request.provider,
          jobId: p.jobId,
          service: j.request.service,
          manifestHash: j.request.manifestHash,
          termsHash: j.request.termsHash,
          feeAtoms: j.request.feeAtoms,
          invoiceHash: serviceHash(i),
          signature: p.signature,
          submittedAt: p.signedAt,
        };
        j.proofBody = proof;
        j.proof = privateSeal(j.request.customer, j.manifest, serviceText(proof), 86400000);
        j.paymentSignature = p.signature;
        save(j);
      }
      guard(id, rev);
      if (j.request.customer !== id)
        throw Error("Choose original customer to deliver payment proof.");
      await deliver(j.proof);
      if (clearServicePending(localStorage, p.signature)) setPending(null);
      setNote(
        "Payment finalized. Provider must independently verify it before analysis; do not pay again.",
      );
    } else if (r.state === "failed" || r.state === "expired") {
      if (clearServicePending(localStorage, p.signature)) setPending(null);
      setNote(
        "Original payment definitively failed or expired after reconciliation. Network fees may have been charged. Request a fresh job if needed.",
      );
    } else
      setNote(
        "Payment pending finality or delivery unknown. New payments locked; retry only saved bytes.",
      );
  }
  async function reconcile(p: PendingPayment) {
    if (!navigator.locks) throw Error("Use Web Locks to reconcile payment safely.");
    await navigator.locks.request("hax-mainnet-sign", { ifAvailable: true }, async (lock) => {
      if (!lock) throw Error("Another payment approval or reconciliation is open.");
      if (loadServicePending(localStorage)?.signature !== p.signature) return;
      await reconcileInner(p);
    });
  }
  async function requestStatus(j: CustomerJob) {
    j = loadServiceJobs(localStorage).find((saved) => saved.request.jobId === j.request.jobId) ?? j;
    const id = sender,
      rev = context.current.revision;
    guard(id, rev);
    if (j.request.customer !== id) throw Error("Choose original customer.");
    if (!j.invoice) {
      if (j.envelope.exp <= Date.now())
        throw Error(
          "Original unpaid request transport expired. No replacement purchase was created.",
        );
      await deliver(j.envelope);
      return;
    }
    if (j.proof && !j.result) {
      if (j.proof.exp <= Date.now()) {
        if (!j.proofBody)
          throw Error("Original payment proof recovery required; do not pay again.");
        j.proof = privateSeal(id, j.manifest, serviceText(j.proofBody), 86400000);
        save(j);
      }
      guard(id, rev);
      await deliver(j.proof);
      guard(id, rev);
    }
    if (!j.statusRequest || j.statusRequest.exp <= Date.now()) {
      j.statusRequest = privateSeal(
        id,
        j.manifest,
        serviceText({
          kind: "hax_service_status_v1",
          customer: id,
          provider: j.request.provider,
          jobId: j.request.jobId,
          service: j.request.service,
          manifestHash: j.request.manifestHash,
          termsHash: j.request.termsHash,
          feeAtoms: j.request.feeAtoms,
          invoiceHash: serviceHash(j.invoice),
        }),
        86400000,
      );
      save(j);
    }
    guard(id, rev);
    await deliver(j.statusRequest);
    await refresh();
  }
  const locked = busy || broken || !!pending;
  return (
    <Section title="Private work · Pre-trade report">
      <div className="space-y-2">
        <p>
          Choose from a small explicitly approved provider set for this customer. Private SOL → USDC
          analysis checks a proposed size, live quote, fees, impact and limits. This report is not a
          trade, profitable strategy or execution approval.
        </p>
        <p className="text-hax-bone-dim">
          A HAX-hosted pilot provider is deployed and operational for one approved customer at 0.10
          USDC (100000 atoms) per report, paid to{" "}
          <span className="break-all">6rnU3veq5NKnKeQuVobhNv25F1i3TzY5oqA1BWnE1mAL</span>. Funded
          end-to-end report delivery remains untested. Operators must run SDK 0.8.0 to answer
          these health probes; readiness alone is not an authenticated response.{" "}
          <a
            href="https://hax-report-provider-production.up.railway.app/manifest.json"
            target="_blank"
            rel="noopener noreferrer"
            className="underline"
          >
            View signed pilot manifest (external, opens in a new tab)
          </a>
          . Copy and import the signed manifest, review its full provider identity, fee and payout,
          then explicitly approve it. Nothing is automatically trusted, requested or paid; the
          signed manifest remains authoritative for every job and invoice. Network fees and any
          required token-account rent are separate and estimated before payment approval.
        </p>
        <label className="block">
          Private work customer
          <select
            aria-label="Private work customer"
            className={inputCls}
            value={sender}
            disabled={busy}
            onChange={(e) => {
              context.current.sender = e.target.value;
              setSender(e.target.value);
              invalidate();
              const r = loadProviderRegistry(localStorage, e.target.value);
              setManifest(
                r.entries.find((entry) => serviceHash(entry.manifest) === r.selected)?.manifest ??
                  null,
              );
            }}
          >
            {hax.identities.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name} · {i.id}
              </option>
            ))}
          </select>
        </label>
        <label className="block">
          Signed service manifest
          <textarea
            aria-label="Signed service manifest"
            className={inputCls}
            rows={3}
            value={paste}
            onChange={(e) => setPaste(e.target.value)}
            placeholder="Paste the operator’s signed hax_service_manifest_v1 JSON"
          />
        </label>
        <Btn
          disabled={busy}
          onClick={() =>
            void work(async () => {
              const m = approvedService(JSON.parse(paste));
              storeRegistry(importProvider(loadProviderRegistry(localStorage, sender), m));
              setManifest(m);
              invalidate();
              setNote(
                "Signature verified, not trusted yet. Review full payout and fee before approving.",
              );
            })
          }
        >
          Import service manifest
        </Btn>
        {manifest && (
          <div className="bevel-in p-2 break-all">
            <p>
              Provider {manifest.card.name} · {manifest.card.id}
            </p>
            <p>Manifest hash {serviceHash(manifest)}</p>
            <p>Payout {manifest.payout}</p>
            <p>
              Exact fee {displayAtoms(manifest.feeAtoms, 6)} USDC ({manifest.feeAtoms} atoms) ·
              Solana mainnet · expires {new Date(manifest.expiresAt).toISOString()}
            </p>
            <p>
              Terms reach this provider; relay stores encrypted messages and metadata. Payments
              publicly reveal payer, provider, amount and opaque reference. Direct payment has
              provider/non-delivery risk, with no escrow or automatic refund.
            </p>
            <Btn
              disabled={locked}
              onClick={() =>
                void work(async () => {
                  if (!sender) throw Error("Choose customer.");
                  const m = approvedService(manifest);
                  storeRegistry(
                    approveProvider(
                      importProvider(loadProviderRegistry(localStorage, sender), m),
                      serviceHash(m),
                    ),
                  );
                  setNote(
                    "Exact provider manifest, payout and fee approved for this customer. No payment authorized.",
                  );
                })
              }
            >
              Approve exact provider & fee
            </Btn>
          </div>
        )}
        <div className="bevel-in p-2 space-y-2">
          <p>
            Saved providers · approvals and observations are local to this customer. Selection sends
            nothing.
          </p>
          {registry.entries.map((entry) => {
            const m = entry.manifest,
              hash = serviceHash(m),
              probe = probes.find((p) => p.request.manifestHash === hash);
            return (
              <div className="bevel-out p-2 space-y-1 break-all" key={hash}>
                <p>
                  {m.card.name} · {m.card.id} · {entry.approved ? "approved" : "not approved"}
                  {registry.selected === hash ? " · selected" : ""}
                </p>
                <p>
                  {displayAtoms(m.feeAtoms, 6)} USDC ({m.feeAtoms} atoms) · payout {m.payout}
                </p>
                <p>
                  {m.service} v{m.serviceVersion} · {m.network} · {m.direction} · pool {m.pool}
                </p>
                <p>
                  Maximum {m.maxAmountAtoms} SOL atoms · slippage {m.maxSlippageBps} bps · expires{" "}
                  {new Date(m.expiresAt).toISOString()}
                </p>
                <p>Manifest hash {hash}</p>
                <p>
                  Health: {probeState(probe)}
                  {probe?.receivedAt
                    ? ` · local receipt ${new Date(probe.receivedAt).toISOString()} · ${entry.responseMs} ms`
                    : probe
                      ? ` · sent ${new Date(probe.dispatchedAt ?? probe.envelope.ts).toISOString()}`
                      : " · no response observed"}
                </p>
                <p>
                  History: {entry.observations.filter((o) => o.outcome === "delivered").length}/
                  {entry.observations.length} observed delivered reports. Not profitability,
                  reputation or a trust guarantee.
                </p>
                <Btn
                  disabled={busy}
                  onClick={() =>
                    void work(async () => {
                      setManifest(m);
                      invalidate();
                    })
                  }
                >
                  Review manifest {m.card.id}
                </Btn>
                <Btn
                  disabled={busy || !entry.approved}
                  onClick={() =>
                    void work(async () => {
                      approvedFor(localStorage, sender, m);
                      storeRegistry(
                        selectProvider(loadProviderRegistry(localStorage, sender), hash),
                      );
                      setManifest(m);
                      invalidate();
                      setNote("Provider selected. No request or payment sent.");
                    })
                  }
                >
                  Select provider {m.card.id}
                </Btn>
                <Btn
                  disabled={busy || !entry.approved}
                  onClick={() => void work(() => checkProvider(hash))}
                >
                  Check health {m.card.id}
                </Btn>
                {probe && !probe.response && (
                  <Btn
                    disabled={busy || !entry.approved}
                    onClick={() => void work(() => checkProvider(hash, probe))}
                  >
                    Retry same health probe {m.card.id}
                  </Btn>
                )}
                <Btn
                  disabled={busy || !entry.approved}
                  onClick={() =>
                    void work(async () => {
                      storeRegistry(
                        approveProvider(loadProviderRegistry(localStorage, sender), hash, false),
                      );
                      invalidate();
                      setNote(
                        "Approval removed. Original invoices, payments and reports retained for recovery.",
                      );
                    })
                  }
                >
                  Remove approval {m.card.id}
                </Btn>
              </div>
            );
          })}
          <label className="block">
            Provider preference
            <select
              aria-label="Provider preference"
              className={inputCls}
              value={preference}
              onChange={(e) => {
                setPreference(e.target.value as Preference);
                setRanking(null);
              }}
            >
              <option value="lowest_fee">Lowest exact fee</option>
              <option value="fastest">Fastest observed response</option>
              <option value="reliable">Reliable observed completion</option>
            </select>
          </label>
          <Btn
            disabled={busy}
            onClick={() =>
              void work(async () => {
                const terms: ServiceTerms = {
                  pool: SERVICE_POOL,
                  direction: "SOL_TO_USDC",
                  amountAtoms: amount,
                  slippageBps: Number(slippage),
                  minOutAtoms: minOut,
                  maxImpactBps: Number(impact),
                  maxFeeAtoms: feeLimit,
                };
                setRanking(
                  rankProviders(
                    loadProviderRegistry(localStorage, sender),
                    terms,
                    preference,
                    approvedService,
                  ),
                );
              })
            }
          >
            Compare approved providers
          </Btn>
          {ranking && (
            <div>
              <p>{ranking.tieRule}</p>
              {!ranking.ranked.length && (
                <p>
                  No eligible recommendation. Check health explicitly; history may be unavailable.
                </p>
              )}
              {ranking.ranked.map((r, index) => (
                <p key={r.hash}>
                  {index + 1}. {r.entry.manifest.card.id} · {r.reason} · {r.samples} completion
                  samples
                </p>
              ))}
              {ranking.unavailable.map((r) => (
                <p key={r.hash}>
                  {r.entry.manifest.card.id}: {r.unavailable}
                </p>
              ))}
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <select
            aria-label="Service payment wallet"
            className={inputCls}
            value={walletName}
            disabled={!!payer || busy}
            onChange={(e) => {
              setWalletName(e.target.value as "Phantom" | "Solflare");
              invalidate();
            }}
          >
            <option>Solflare</option>
            <option>Phantom</option>
          </select>
          <Btn
            disabled={locked}
            onClick={() =>
              void work(async () => {
                const w = walletProvider(walletName);
                await w.connect();
                setWallet(w);
                setPayer(w.publicKey?.toBase58() ?? "");
                invalidate();
              })
            }
          >
            Connect payment wallet
          </Btn>
        </div>
        {payer && <p className="break-all">Payment payer {payer}</p>}
        <p className="break-all text-[10px]">Supported SOL → USDC pool · {SERVICE_POOL}</p>
        {[
          ["Proposed SOL base units", amount, setAmount],
          ["Report slippage bps", slippage, setSlippage],
          ["Required minimum USDC atoms", minOut, setMinOut],
          ["Maximum impact bps", impact, setImpact],
          ["Maximum pool fee atoms", feeLimit, setFeeLimit],
        ].map(([name, value, set]) => (
          <label className="block" key={name as string}>
            {name as string}
            <input
              aria-label={name as string}
              className={inputCls}
              value={value as string}
              disabled={busy}
              onChange={(e) => {
                (set as (s: string) => void)(e.target.value);
                invalidate();
              }}
            />
          </label>
        ))}
        <p className="text-hax-bone-dim">
          Pool fee is reported in its actual input/output mint; the limit is in that mint’s base
          units. Service fee is separate USDC.
        </p>
        <Btn
          disabled={
            locked ||
            !manifest ||
            registry.selected !== serviceHash(manifest) ||
            !payer ||
            !hax.ready
          }
          onClick={() =>
            void work(async () => {
              const m = approvedService(manifest),
                id = sender,
                rev = context.current.revision;
              guard(id, rev, m);
              if (loadServicePending(localStorage)) throw Error("Resolve saved payment first.");
              const i = localIdentity(id)!;
              const bytes = crypto.getRandomValues(new Uint8Array(16)),
                jobId = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
              new PublicKey(payer);
              const terms = {
                pool: SERVICE_POOL,
                direction: "SOL_TO_USDC" as const,
                amountAtoms: amount,
                slippageBps: Number(slippage),
                minOutAtoms: minOut,
                maxImpactBps: Number(impact),
                maxFeeAtoms: feeLimit,
              };
              const now = Date.now();
              const r = bindRequest(
                signService(
                  {
                    kind: "hax_service_request_v1",
                    customer: id,
                    customerKey: i.sig,
                    provider: m.card.id,
                    jobId,
                    service: m.service,
                    manifestHash: serviceHash(m),
                    termsHash: serviceHash(terms),
                    feeAtoms: m.feeAtoms,
                    terms,
                    payer,
                    issuedAt: now,
                    expiresAt: Math.min(m.expiresAt, now + 86400000),
                  },
                  i.sigSk,
                ),
                m,
              );
              if (loadProviderRegistry(localStorage, id).selected !== serviceHash(m))
                throw Error("Explicitly select this reviewed provider first.");
              const env = privateSeal(id, m, serviceText(r), r.expiresAt - Date.now());
              save({ manifest: m, request: r, envelope: env, dispatchedAt: Date.now() });
              guard(id, rev, m);
              await deliver(env);
              guard(id, rev, m);
              setNote(
                "Private request saved and queued. Refresh for an authenticated invoice; nothing paid.",
              );
            })
          }
        >
          Request encrypted invoice
        </Btn>
        <Btn disabled={busy} onClick={() => void work(refresh)}>
          Refresh private work
        </Btn>
        {jobs
          .filter((j) => j.request.customer === sender)
          .map((j) => (
            <div className="bevel-in p-2 space-y-1" key={j.request.jobId}>
              <p>
                Job {j.request.jobId} ·{" "}
                {j.result?.state ??
                  j.notice?.state ??
                  (j.paymentSignature
                    ? "paid — provider verification pending"
                    : j.invoice
                      ? "invoice received"
                      : "invoice requested")}
              </p>
              {j.notice?.state === "payment_rejected" && (
                <p className="text-hax-red">
                  Provider has not verified payment. Reconcile your original signature; never pay
                  again without a definitive failure.
                </p>
              )}
              <p>
                Provider {j.manifest.card.id} · proposed {j.request.terms.amountAtoms} SOL atoms
              </p>
              <Btn disabled={busy} onClick={() => void work(() => requestStatus(j))}>
                Retry request / check report
              </Btn>
              {j.invoice && !j.paymentSignature && !j.result && (
                <>
                  <p>
                    Invoice fee {displayAtoms(j.invoice.feeAtoms, 6)} USDC · payout{" "}
                    <span className="break-all">{j.invoice.payout}</span>
                  </p>
                  <Btn
                    disabled={locked || !wallet || payer !== j.invoice.payer}
                    onClick={() =>
                      void work(async () => {
                        const id = sender,
                          rev = context.current.revision;
                        guard(id, rev, j.manifest);
                        bindInvoice(
                          j.invoice,
                          j.request,
                          approvedService(j.manifest),
                          j.envelope.id,
                        );
                        const p = await prepare({
                          data: { manifest: j.manifest, invoice: j.invoice! },
                        });
                        guard(id, rev, j.manifest);
                        if (wallet?.publicKey?.toBase58() !== p.invoice.payer)
                          throw Error("Payment wallet changed.");
                        setPreview(p);
                        setRisk(false);
                      })
                    }
                  >
                    Prepare invoice payment
                  </Btn>
                </>
              )}
              {j.result && (
                <>
                  <p>
                    Report{" "}
                    {j.result.limitsPassed
                      ? "limits passed"
                      : "limits failed / analysis unavailable"}{" "}
                    · observed {new Date(j.result.observedAt).toISOString()} · slot {j.result.slot}
                  </p>
                  <p>
                    Estimate {j.result.estimateOutAtoms} · minimum {j.result.minOutAtoms} USDC atoms
                    · pool fee {j.result.feeEstimateAtoms} ({j.result.feeMint}) · impact{" "}
                    {j.result.priceImpactPct}%
                  </p>
                  {j.result.state !== "delivered" && (
                    <p className="text-hax-red">
                      Paid job failed; refund due requires operator resolution. No automatic
                      repayment occurred. Retry status for the saved report; do not pay again.
                    </p>
                  )}
                  <p>
                    Indicative confirmed-bank analysis only. Any swap requires a fresh executable
                    quote, simulation and separate wallet approval.
                  </p>
                </>
              )}
            </div>
          ))}
        {preview && (
          <div className="bevel-in p-2 space-y-1">
            <p>
              Review service payment · {displayAtoms(preview.invoice.feeAtoms, 6)} USDC to{" "}
              <span className="break-all">{preview.invoice.payout}</span>
            </p>
            <p>
              Estimated network fee {displayAtoms(preview.networkFeeLamports, 9)} SOL · estimated
              required account rent {displayAtoms(preview.rentLamports, 9)} SOL, separate from the
              service price
            </p>
            <label className="block">
              <input
                type="checkbox"
                aria-label="Acknowledge public direct payment risk"
                checked={risk}
                onChange={(e) => setRisk(e.target.checked)}
              />{" "}
              I accept public direct payment and provider non-delivery risk. No escrow or automatic
              refund.
            </label>
            <Btn
              disabled={locked || !risk || !wallet}
              onClick={() =>
                void work(async () => {
                  if (!navigator.locks)
                    throw Error("Use a browser with Web Locks for safe approvals.");
                  const id = sender,
                    rev = context.current.revision;
                  await navigator.locks.request(
                    "hax-mainnet-sign",
                    { ifAvailable: true },
                    async (lock) => {
                      if (!lock) throw Error("Another wallet approval is open.");
                      const current = () => {
                        const j = loadServiceJobs(localStorage).find(
                          (j) => j.request.jobId === preview.invoice.jobId,
                        );
                        if (!j) throw Error("Original job missing.");
                        return j;
                      };
                      const j = current();
                      const check = () => {
                        const j = current();
                        guard(id, rev, j.manifest);
                        if (loadServicePending(localStorage) || j.paymentSignature)
                          throw Error("Resolve original payment. Never pay twice.");
                        if (
                          !verifyEnvelope(j.envelope) ||
                          j.envelope.fromSig !== localIdentity(id)?.sig ||
                          serviceHash(j.invoice) !== serviceHash(preview.invoice)
                        )
                          throw Error("Original request or invoice changed.");
                        bindInvoice(
                          preview.invoice,
                          j.request,
                          approvedService(j.manifest),
                          j.envelope.id,
                        );
                        if (wallet?.publicKey?.toBase58() !== preview.invoice.payer)
                          throw Error("Wallet changed.");
                      };
                      check();
                      let p: Awaited<ReturnType<typeof signServicePayment>>;
                      try {
                        p = await signServicePayment(wallet!, preview, check);
                      } catch (e) {
                        if (!(e instanceof WalletSignError)) throw e;
                        // nothing was saved or sent: drop only the stale preview so the same invoice is prepared fresh
                        setPreview(null);
                        throw Error(
                          `${e.message} Your invoice is unchanged: prepare the same payment again. No new request or invoice is needed.`,
                        );
                      }
                      persistServicePending(localStorage, p);
                      setPending(p);
                      setPreview(null);
                      await broadcast({
                        data: {
                          manifest: j.manifest,
                          invoice: preview.invoice,
                          signedTransaction: p.signedTransaction,
                        },
                      });
                      setNote(
                        "Payment submitted or pending. Reconcile saved signature; no further payment approval allowed.",
                      );
                    },
                  );
                })
              }
            >
              Approve USDC service payment in wallet
            </Btn>
          </div>
        )}
        {pending && (
          <div className="bevel-in p-2 break-all">
            <p>
              Saved payment {pending.state} · {pending.signature}
            </p>
            <p>
              New payments locked until this signature is definitively reconciled. Retries reuse
              identical bytes.
            </p>
            <Btn disabled={busy} onClick={() => void work(() => reconcile(pending))}>
              Reconcile saved payment
            </Btn>
            <Btn
              disabled={busy || pending.state === "confirmed" || pending.state === "finalized"}
              onClick={() =>
                void work(async () => {
                  const j = loadServiceJobs(localStorage).find(
                    (j) => j.request.jobId === pending.jobId,
                  );
                  if (!j?.invoice) throw Error("Original invoice missing.");
                  await broadcast({
                    data: {
                      manifest: j.manifest,
                      invoice: j.invoice,
                      signedTransaction: pending.signedTransaction,
                    },
                  });
                  setNote(
                    "Same saved payment bytes retried. Reconcile signature; do not approve another.",
                  );
                })
              }
            >
              Retry same payment bytes
            </Btn>
          </div>
        )}
        {note && (
          <p role="status" className="text-hax-lavender">
            {note}
          </p>
        )}
      </div>
    </Section>
  );
}
