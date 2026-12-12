/** Shared bounded, requester-scoped registry. Imports are not approvals; jobs keep their own manifests. */
import {
  serviceHash,
  serviceTermsSchema,
  type ServiceManifest,
  type ServiceTerms,
} from "./service-wire.js";
export const SERVICE_REGISTRY_KEY = "hax.private-work.registry.v1";
export const HEALTH_FRESH_MS = 120000;
export type Observation = {
  jobId: string;
  outcome: "delivered" | "failed" | "refund_due";
  receivedAt: number;
  elapsedMs: number;
};
export type ProviderEntry = {
  manifest: ServiceManifest;
  approved: boolean;
  observations: Observation[];
  seenJobs?: string[];
  responsiveAt?: number;
  responseMs?: number;
  healthProbes?: string[];
};
export function recordHealth(
  entry: ProviderEntry,
  probeId: string,
  receivedAt: number,
  dispatchedAt: number,
): ProviderEntry {
  if (entry.healthProbes?.includes(probeId)) return entry;
  if (
    !Number.isSafeInteger(receivedAt) ||
    !Number.isSafeInteger(dispatchedAt) ||
    receivedAt < dispatchedAt
  )
    throw Error("Invalid local health timing.");
  if ((entry.healthProbes?.length ?? 0) >= 1000)
    throw Error("Health observation capacity reached.");
  const latest = receivedAt >= (entry.responsiveAt ?? 0);
  return {
    ...entry,
    healthProbes: [...(entry.healthProbes ?? []), probeId],
    ...(latest ? { responsiveAt: receivedAt, responseMs: receivedAt - dispatchedAt } : {}),
  };
}
export type ServiceRegistry = { entries: ProviderEntry[]; selected?: string };
export const emptyRegistry = (): ServiceRegistry => ({ entries: [] });
export function importProvider(
  registry: ServiceRegistry,
  manifest: ServiceManifest,
): ServiceRegistry {
  const hash = serviceHash(manifest);
  if (registry.entries.some((e) => serviceHash(e.manifest) === hash)) return registry;
  if (registry.entries.length >= 16)
    throw Error(
      "Provider registry full (16 manifests). Retain unresolved jobs before managing entries.",
    );
  return {
    ...registry,
    entries: [...registry.entries, { manifest, approved: false, observations: [] }],
  };
}
export function approveProvider(
  registry: ServiceRegistry,
  hash: string,
  approved = true,
): ServiceRegistry {
  if (!registry.entries.some((e) => serviceHash(e.manifest) === hash))
    throw Error("Import exact signed manifest first.");
  return {
    ...registry,
    entries: registry.entries.map((e) =>
      serviceHash(e.manifest) === hash ? { ...e, approved } : e,
    ),
  };
}
export function selectProvider(registry: ServiceRegistry, hash: string): ServiceRegistry {
  if (!registry.entries.some((e) => serviceHash(e.manifest) === hash && e.approved))
    throw Error("Approve exact provider before selection.");
  return { ...registry, selected: hash };
}
export function recordCompletion(entry: ProviderEntry, event: Observation): ProviderEntry {
  if (
    !Number.isSafeInteger(event.receivedAt) ||
    !Number.isSafeInteger(event.elapsedMs) ||
    event.elapsedMs < 0
  )
    throw Error("Invalid local observation.");
  if (
    entry.seenJobs?.includes(event.jobId) ||
    entry.observations.some((e) => e.jobId === event.jobId)
  )
    return entry;
  if ((entry.seenJobs?.length ?? 0) >= 1000)
    throw Error("Observed job capacity reached. Keep historical dedup records.");
  return {
    ...entry,
    seenJobs: [...(entry.seenJobs ?? entry.observations.map((o) => o.jobId)), event.jobId],
    observations: [...entry.observations, event]
      .sort((a, b) => a.receivedAt - b.receivedAt || a.jobId.localeCompare(b.jobId))
      .slice(-40),
  };
}
export type Preference = "lowest_fee" | "fastest" | "reliable";
export function rankProviders(
  registry: ServiceRegistry,
  raw: ServiceTerms,
  preference: Preference,
  verify: (m: ServiceManifest, now: number) => ServiceManifest,
  now = Date.now(),
) {
  const terms = serviceTermsSchema.parse(raw);
  const rows = registry.entries.map((entry) => {
    const m = entry.manifest,
      hash = serviceHash(m);
    let unavailable = "";
    try {
      verify(m, now);
    } catch {
      unavailable = "invalid or expired manifest";
    }
    if (!entry.approved) unavailable = "not approved";
    else if (
      !unavailable &&
      (m.service !== "meteora_pretrade" ||
        m.network !== "solana-mainnet" ||
        m.pool !== terms.pool ||
        m.direction !== terms.direction ||
        BigInt(terms.amountAtoms) > BigInt(m.maxAmountAtoms) ||
        terms.slippageBps > m.maxSlippageBps)
    )
      unavailable = "unsupported service or constraints";
    else if (
      !unavailable &&
      (!entry.responsiveAt ||
        entry.responsiveAt > now ||
        now - entry.responsiveAt > HEALTH_FRESH_MS)
    )
      unavailable = "no fresh authenticated health response";
    const successes = entry.observations.filter((o) => o.outcome === "delivered").length,
      samples = entry.observations.length;
    if (!unavailable && preference === "fastest" && entry.responseMs === undefined)
      unavailable = "no observed response time";
    if (!unavailable && preference === "reliable" && !samples)
      unavailable = "no observed completion history";
    return {
      entry,
      hash,
      unavailable,
      successes,
      samples,
      reason:
        preference === "lowest_fee"
          ? `exact fee ${m.feeAtoms} USDC atoms`
          : preference === "fastest"
            ? `local health response ${entry.responseMs ?? "unknown"} ms (${entry.healthProbes?.length ?? (entry.responseMs === undefined ? 0 : 1)} health samples)`
            : `${successes}/${samples} observed completed reports`,
    };
  });
  const ranked = rows
    .filter((r) => !r.unavailable)
    .sort((a, b) => {
      let c = 0;
      if (preference === "lowest_fee") {
        const d = BigInt(a.entry.manifest.feeAtoms) - BigInt(b.entry.manifest.feeAtoms);
        c = d < 0n ? -1 : d > 0n ? 1 : 0;
      }
      if (preference === "fastest") c = a.entry.responseMs! - b.entry.responseMs!;
      if (preference === "reliable") c = b.successes * a.samples - a.successes * b.samples;
      return (
        c ||
        a.entry.manifest.card.id.localeCompare(b.entry.manifest.card.id) ||
        a.hash.localeCompare(b.hash)
      );
    });
  return {
    ranked,
    unavailable: rows.filter((r) => r.unavailable),
    tieRule:
      "Equal scores: provider identity, then full manifest hash (lexical). Selection sends nothing.",
  };
}

