import { useEffect, useRef, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { PublicKey } from "@solana/web3.js";
import {
  addContact,
  getSnap,
  localIdentity,
  sendSealed,
  useHax,
  sealFor,
} from "@/lib/hax-store";
import { open, verifyEnvelope } from "@/lib/hax-crypto";
import { queueHosted, syncHostedInbox } from "@/lib/hax-store";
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
  approvedFor,
  applyServiceReply,
  SERVICE_APPROVALS_KEY,
  SERVICE_PENDING_KEY,
  type CustomerJob,
  type PendingPayment,
} from "@/lib/service-customer";
import {
  preparePayment,
  broadcastPayment,
  paymentStatus,
} from "@/lib/service-payment.functions";
import type { PaymentPreview } from "@/lib/service-payment";
import { walletProvider, type TradeWallet } from "@/lib/trade-wallet";
import { displayAtoms } from "@/lib/mainnet-trade";
import { Btn, Section, inputCls } from "../ui";
export function PrivateWork() {
  const hax = useHax(),
    prepare = useServerFn(preparePayment),
    broadcast = useServerFn(broadcastPayment),
    status = useServerFn(paymentStatus);
  const [sender, setSender] = useState(""),
    [paste, setPaste] = useState(""),
    [manifest, setManifest] = useState<ServiceManifest | null>(null),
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
    } catch {
      setBroken(true);
      setNote(
        "Saved private work or payment is unreadable. Check wallet history; new payments are locked.",
      );
    }
  };
  useEffect(() => {
    restore();
    window.addEventListener("storage", restore);
    return () => window.removeEventListener("storage", restore);
  }, []);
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
      throw Error(
        "Customer or reviewed terms changed. Retry for this customer.",
      );
    if (m) approvedFor(localStorage, id, m);
  };
  async function work(fn: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      if (!navigator.locks)
        throw Error("Use a browser with Web Locks for safe private work.");
      await navigator.locks.request(
        "hax-private-work-state",
        { ifAvailable: true },
        async (lock) => {
          if (!lock)
            throw Error(
              "Private work is being updated in another tab. Retry shortly.",
            );
          await fn();
        },
      );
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
    await queueHosted(e);
  }
  async function refresh() {
    const id = sender,
      rev = context.current.revision,
      i = localIdentity(id);
    if (!i) throw Error("Choose a local customer.");
    await syncHostedInbox(i.id);
    guard(id, rev);
    for (let j of loadServiceJobs(localStorage).filter(
      (j) => j.request.customer === id,
    )) {
      if (
        !verifyEnvelope(j.envelope) ||
        j.envelope.fromSig !== i.sig ||
        j.envelope.to !== j.manifest.card.id
      )
        throw Error("Original service request binding invalid.");
      for (const record of Object.values(
        getSnap().relay?.state.records ?? {},
      )) {
        const e = record.env;
        if (
          e.from !== j.manifest.card.id ||
          e.to !== id ||
          e.fromSig !== j.manifest.card.sig
        )
          continue;
        try {
          j = applyServiceReply(j, open(i, e, j.manifest.card));
        } catch (e) {
          setNote(e instanceof Error ? e.message : "Service reply rejected.");
        }
      }
      save(j);
    }
    setNote(
      "Private inbox refreshed. Only authenticated bound service replies are accepted.",
    );
  }
  async function reconcileInner(p: PendingPayment) {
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
    const j = loadServiceJobs(localStorage).find(
      (j) => j.request.jobId === p.jobId,
    );
    if (!j)
      throw Error("Original payment job missing. Saved signature retained.");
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
        j.proof = sealFor(
          j.request.customer,
          j.request.provider,
          serviceText(proof),
          86400000,
        );
        j.paymentSignature = p.signature;
        save(j);
      }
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
    if (!navigator.locks)
      throw Error("Use Web Locks to reconcile payment safely.");
    await navigator.locks.request(
      "hax-mainnet-sign",
      { ifAvailable: true },
      async (lock) => {
        if (!lock)
          throw Error("Another payment approval or reconciliation is open.");
        if (loadServicePending(localStorage)?.signature !== p.signature) return;
        await reconcileInner(p);
      },
    );
  }
  async function requestStatus(j: CustomerJob) {
    const id = sender,
      rev = context.current.revision;
    guard(id, rev);
    if (j.request.customer !== id) throw Error("Choose original customer.");
    if (!j.invoice) {
      await deliver(j.envelope);
      return;
    }
    if (j.proof && !j.result) {
      if (j.proof.exp <= Date.now()) {
        if (!j.proofBody)
          throw Error(
            "Original payment proof recovery required; do not pay again.",
          );
        j.proof = sealFor(
          id,
          j.manifest.card.id,
          serviceText(j.proofBody),
          86400000,
        );
        save(j);
      }
      guard(id, rev);
      await deliver(j.proof);
      guard(id, rev);
    }
    if (!j.statusRequest || j.statusRequest.exp <= Date.now()) {
      j.statusRequest = sealFor(
        id,
        j.manifest.card.id,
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
          One customer, one explicitly approved operator-run provider. Private
          SOL → USDC analysis checks a proposed size, live quote, fees, impact
          and limits. This report is not a trade, profitable strategy or
          execution approval.
        </p>
        <p className="text-hax-bone-dim">
          Approved pilot publishing terms: 0.10 USDC (100000 atoms) per report to{" "}
          <span className="break-all">6rnU3veq5NKnKeQuVobhNv25F1i3TzY5oqA1BWnE1mAL</span>.
          No provider is hosted or auto-approved: import your operator’s signed
          manifest, which remains authoritative for every job and invoice.
          Network fees and any required token-account rent are separate and
          estimated before payment approval.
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
              setManifest(null);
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
              addContact(m.card);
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
              Exact fee {displayAtoms(manifest.feeAtoms, 6)} USDC (
              {manifest.feeAtoms} atoms) · Solana mainnet · expires{" "}
              {new Date(manifest.expiresAt).toISOString()}
            </p>
            <p>
              Terms reach this provider; relay stores encrypted messages and
              metadata. Payments publicly reveal payer, provider, amount and
              opaque reference. Direct payment has provider/non-delivery risk,
              with no escrow or automatic refund.
            </p>
            <Btn
              disabled={locked}
              onClick={() =>
                void work(async () => {
                  if (!sender) throw Error("Choose customer.");
                  const m = approvedService(manifest),
                    a = JSON.parse(
                      localStorage.getItem(SERVICE_APPROVALS_KEY) || "{}",
                    );
                  a[sender] = serviceHash(m);
                  localStorage.setItem(
                    SERVICE_APPROVALS_KEY,
                    JSON.stringify(a),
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
        <p className="break-all text-[10px]">
          Supported SOL → USDC pool · {SERVICE_POOL}
        </p>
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
          Pool fee is reported in its actual input/output mint; the limit is in
          that mint’s base units. Service fee is separate USDC.
        </p>
        <Btn
          disabled={locked || !manifest || !payer || !hax.ready}
          onClick={() =>
            void work(async () => {
              const m = approvedService(manifest),
                id = sender,
                rev = context.current.revision;
              guard(id, rev, m);
              if (loadServicePending(localStorage))
                throw Error("Resolve saved payment first.");
              const i = localIdentity(id)!;
              const bytes = crypto.getRandomValues(new Uint8Array(16)),
                jobId = [...bytes]
                  .map((b) => b.toString(16).padStart(2, "0"))
                  .join("");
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
              const { env } = sendSealed(
                id,
                m.card.id,
                serviceText(r),
                r.expiresAt - Date.now(),
              );
              save({ manifest: m, request: r, envelope: env });
              guard(id, rev, m);
              await deliver(env);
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
                  Provider has not verified payment. Reconcile your original
                  signature; never pay again without a definitive failure.
                </p>
              )}
              <p>
                Provider {j.manifest.card.id} · proposed{" "}
                {j.request.terms.amountAtoms} SOL atoms
              </p>
              <Btn
                disabled={busy}
                onClick={() => void work(() => requestStatus(j))}
              >
                Retry request / check report
              </Btn>
              {j.invoice && !j.paymentSignature && !j.result && (
                <>
                  <p>
                    Invoice fee {displayAtoms(j.invoice.feeAtoms, 6)} USDC ·
                    payout <span className="break-all">{j.invoice.payout}</span>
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
                    · observed {new Date(j.result.observedAt).toISOString()} ·
                    slot {j.result.slot}
                  </p>
                  <p>
                    Estimate {j.result.estimateOutAtoms} · minimum{" "}
                    {j.result.minOutAtoms} USDC atoms · pool fee{" "}
                    {j.result.feeEstimateAtoms} ({j.result.feeMint}) · impact{" "}
                    {j.result.priceImpactPct}%
                  </p>
                  {j.result.state !== "delivered" && (
                    <p className="text-hax-red">
                      Paid job failed; refund due requires operator resolution.
                      No automatic repayment occurred. Retry status for the
                      saved report; do not pay again.
                    </p>
                  )}
                  <p>
                    Indicative confirmed-bank analysis only. Any swap requires a
                    fresh executable quote, simulation and separate wallet
                    approval.
                  </p>
                </>
              )}
            </div>
          ))}
        {preview && (
          <div className="bevel-in p-2 space-y-1">
            <p>
              Review service payment ·{" "}
              {displayAtoms(preview.invoice.feeAtoms, 6)} USDC to{" "}
              <span className="break-all">{preview.invoice.payout}</span>
            </p>
            <p>
              Estimated network fee {displayAtoms(preview.networkFeeLamports, 9)} SOL ·
              estimated required account rent {displayAtoms(preview.rentLamports, 9)} SOL,
              separate from the service price
            </p>
            <label className="block">
              <input
                type="checkbox"
                aria-label="Acknowledge public direct payment risk"
                checked={risk}
                onChange={(e) => setRisk(e.target.checked)}
              />{" "}
              I accept public direct payment and provider non-delivery risk. No
              escrow or automatic refund.
            </label>
            <Btn
              disabled={locked || !risk || !wallet}
              onClick={() =>
                void work(async () => {
                  if (!navigator.locks)
                    throw Error(
                      "Use a browser with Web Locks for safe approvals.",
                    );
                  const id = sender,
                    rev = context.current.revision;
                  await navigator.locks.request(
                    "hax-mainnet-sign",
                    { ifAvailable: true },
                    async (lock) => {
                      if (!lock)
                        throw Error("Another wallet approval is open.");
                      const j = loadServiceJobs(localStorage).find(
                        (j) => j.request.jobId === preview.invoice.jobId,
                      );
                      if (!j) throw Error("Original job missing.");
                      const check = () => {
                        guard(id, rev, j.manifest);
                        const latest = loadServiceJobs(localStorage).find(
                          (x) => x.request.jobId === j.request.jobId,
                        );
                        if (
                          !latest ||
                          loadServicePending(localStorage) ||
                          latest.paymentSignature ||
                          latest.result
                        )
                          throw Error(
                            "Resolve original payment. Never pay twice.",
                          );
                        if (
                          !verifyEnvelope(j.envelope) ||
                          j.envelope.fromSig !== localIdentity(id)?.sig ||
                          serviceHash(j.invoice) !==
                            serviceHash(preview.invoice)
                        )
                          throw Error("Original request or invoice changed.");
                        bindInvoice(
                          preview.invoice,
                          j.request,
                          approvedService(j.manifest),
                          j.envelope.id,
                        );
                        if (
                          wallet?.publicKey?.toBase58() !==
                          preview.invoice.payer
                        )
                          throw Error("Wallet changed.");
                      };
                      check();
                      const p = await signServicePayment(
                        wallet!,
                        preview,
                        check,
                      );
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
              New payments locked until this signature is definitively
              reconciled. Retries reuse identical bytes.
            </p>
            <Btn
              disabled={busy}
              onClick={() => void work(() => reconcile(pending))}
            >
              Reconcile saved payment
            </Btn>
            <Btn
              disabled={
                busy ||
                pending.state === "confirmed" ||
                pending.state === "finalized"
              }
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
