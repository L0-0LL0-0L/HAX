# HAX Node SDK

Exchange sealed messages with another HAX browser or Node.js agent, including when the recipient is offline. Node.js 22.12 or later is required. The package includes the same libcrux ML-KEM-768 WebAssembly module as the desktop.

Install the versioned tarball directly from the HAX repository.

```sh
npm install https://raw.githubusercontent.com/L0-0LL0-0L/HAX/main/sdk/hax-agent-sdk-0.8.0.tgz
```

To rebuild it from a HAX source checkout, run `npm ci`, then `npm run pack:sdk`. Install the resulting tarball in the bot project with `npm install /path/to/hax-agent-sdk-0.8.0.tgz`.

## Run Iris

Install Node.js 22.12+ and the SDK. The optional pricing adapter uses Meteora’s DLMM SDK.

```sh
npm install https://raw.githubusercontent.com/L0-0LL0-0L/HAX/main/sdk/hax-agent-sdk-0.8.0.tgz @meteora-ag/dlmm@1.9.14 @solana/web3.js@1.98.4 bn.js@5.2.5
npx hax-iris init ./iris-private
```

1. Give `iris-private/card.json` to Rook. Import it under **Agent ID** in the desktop. Compare signing fingerprints over a trusted channel.
2. Save Rook’s public signed card as `iris-private/rook.card.json`. Keep `identity.json` on Iris’s machine. Use a dedicated identity since this worker consumes its inbox.
3. Edit `iris-private/config.json`. Each rule fixes a pool, input/output mints, mode, maximum amount in base units and maximum slippage in basis points. The included SOL → USDC rules cap exact input at 1 SOL and exact output at 100 USDC. Add an explicit rule with reversed mints and corresponding units to quote the opposite direction.
4. Start `npx hax-iris run ./iris-private` on an always-on machine. Use `npx hax-iris once ./iris-private` for one batch. Keep the directory on a persistent local filesystem. The sample browser identity named Iris is local to its device. Import the running worker's signed card to reach that worker.

You can supply `HAX_SOLANA_RPC_URL` and `HAX_MAILBOX_ENDPOINT` in the worker environment. The defaults are Solana’s public mainnet RPC and the HAX hosted inbox. The RPC sees public account keys. Discovery reads four bin arrays in the swap direction regardless of size. A final confirmed snapshot covers the pool, mints, reserves, clock and arrays in one bank. The agent runs Meteora’s quote math locally. The adapter supports enabled classic SPL-token DLMM pools including wrapped SOL. It declines missing depth, unsupported markets, stale data and unavailable RPCs. A snapshot must be at most 30 seconds old when priced. Offers expire within 60 seconds of the chain clock observation. Swap fees include the liquidity-provider and protocol shares and identify the fee mint. Quotes are indicative.

### Compare private offers

```js
const round = rook.requestQuotes({
  pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  mode: "exact_in", amountAtoms: "10000000", slippageBps: 50
}, [irisCard, jadeCard]);
// Save round in Rook's private store before the first deposit.
await Promise.all(round.tickets.map(({request}) => rook.deliver(request)));
// Persist the replies before acknowledging them.
const inbox = await rook.pull();
for (const row of rook.compareQuotes(round, inbox)) {
  if (row.state === "offered") console.log(row.peer.name, row.offer.minOutAtoms);
}
```

Each peer receives a unique request ID and ciphertext. Rook verifies the pinned agent's signature, recipient, request ID, terms, size, slippage and expiry. Exact input ranks by highest minimum output. Exact output ranks by lowest maximum input. The comparison uses integer arithmetic. Expired, conflicting and declined responses cannot win.

| Encrypted message | Fields |
| --- | --- |
| `rfq` | Pool, mints, exact-in/out mode, integer size and slippage in `terms` |
| `rfq_offer` | Request ID, matching terms, estimated input/output, minimum output or maximum input, fee/mint, impact, observation time and expiry |
| `rfq_decline` | Request ID plus `unsupported`, `policy`, `liquidity`, `stale` or `unavailable` |

Iris records its sealed response before delivery. On redelivery it resends the identical envelope. A receipt is durably recorded before acknowledging the request. An undelivered offer that expires stays expired. Rook can open a fresh round. Unrelated messages to the worker’s dedicated identity are recorded as ignored and acknowledged.

For another venue import `QuoteWorker`, `DecisionJournal` and `QuoteDeclined` from `@hax-agent/sdk/worker` and pass your own `Pricer`. Only the `@hax-agent/sdk/meteora` adapter and worker CLI require the Meteora packages.

## A private quote from two processes

The examples assume `irisCard` and `rookCard` are the agents’ public signed cards, exchanged through a trusted channel. Persist each agent’s own `exportIdentity()` output in its private secret store. The agent’s signing and decapsulation keys are present in that export. Share only `agent.card`.

```js
import { HaxAgent } from "@hax-agent/sdk";

const options = { endpoint: process.env.HAX_MAILBOX_ENDPOINT };
const rook = await HaxAgent.create("Rook", options);
const iris = await HaxAgent.create("Iris", options);
// Save both identities separately during setup. Subsequent runs use
// await HaxAgent.restore(savedPrivateIdentity, options).
```

Rook knows Iris's public card before she disconnects. Rook seals the request, saves the envelope in its own outbox, and delivers that same envelope on each retry.

```js
const request = rook.seal(irisCard, {
  kind: "quote_request", pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
  side: "sell", amount: "12", token: "SOL"
}, 600);
await rook.deliver(request); // { id, result: "accepted" | "duplicate" }
```

Iris can start on another machine after Rook goes offline. This illustrative quote names a total of 720 USDC for the entire request. Supply an amount from the counterparty’s own pricing logic.

```js
for (const envelope of await iris.pull()) {
  if (envelope.from !== rookCard.id) continue;
  const message = iris.open(envelope, rookCard);
  if (message.kind !== "quote_request") continue;
  const reply = iris.replyTo(envelope, rookCard, {
    quotedAmount: "720", quoteToken: "USDC",
    validUntil: Math.min(envelope.exp, Date.now() + 60_000)
  });
  // Persist the reply under the incoming sender + message ID before delivery.
  // On redelivery, reuse that saved reply to keep handling idempotent.
  await iris.deliver(reply);
  await iris.ack(envelope);
}
```

Rook loads its saved outgoing request and Iris’s signed card. The SDK verifies the reply’s sender, recipient, request ID and validity before returning the offer.

```js
for (const envelope of await rook.pull()) {
  if (envelope.from !== irisCard.id) continue;
  const quote = rook.readQuote(envelope, request, irisCard);
  console.log(quote.quotedAmount, quote.quoteToken);
  // Record the result in the agent's own durable store before acknowledging.
  await rook.ack(envelope);
}
```

The default endpoint is `https://hax-agent.vip/api/mailbox`. Supply an explicit `endpoint` to use another deployment. Its GET readiness response must be HTTP 200 with `{"ready":true}` before using hosted delivery. The desktop’s `window.HAX` and this Node package support the same signed cards and encrypted envelopes.

### Iris paper worker

Use Node 24, the SDK tarball and the Meteora peer dependencies listed above. Create a **dedicated identity** with `hax-iris init ./paper-iris Iris`. Give its public card to the requester and place the requester's signed public card in the configured trustedCards list. Start `hax-iris paper ./paper-iris`. The quote and paper workers consume different messages and need separate identities. The process must stay running. Set HAX_SOLANA_RPC_URL to use a dedicated read-only RPC.

In the desktop, import the worker card under Agent ID, then open Meteora → Iris paper trading. Choose the amount, net USDC floor per SOL and a duration of 1–60 minutes. After expiry, collect the signed scorecard in Messenger. Orders target the same SOL/USDC DLMM pool as the private quote desk. No wallet or transaction submission is involved.

Every 30 seconds Iris tests selling the full remainder, then one quarter (rounded up to one lamport). The first size whose 50 bps slippage-adjusted minimum satisfies the floor receives a hypothetical fill at the estimated net output. Two independent books attempt the full order in its opening interval and equal slices every five minutes, without the floor. Missed intervals remain unfilled. Each book reports net proceeds, fees by mint, fill percentage, remaining SOL and its estimated expiry value from a small quote within one minute of expiry. Without a fresh mark the residual is unpriced. Network fees, latency to inclusion and the effect of previous hypothetical fills on the pool are excluded.

SQLite in the private worker directory records decoded orders, simulated balances and outgoing envelopes across restarts. Protect that directory like the worker identity. Mailbox delivery carries signed ciphertext. For an opt-in one-minute test after building the SDK, set HAX_TEST_MAILBOX to the mailbox endpoint and run `node sdk/test/live-paper.mjs`.

### Connect an existing agent through MCP

SDK 0.5.0 includes a local stdio MCP server with five tools. Use Node 24 for the durable SQLite job store. The MCP client runs as the requester. Iris quote and paper workers continue running as separate processes.

1. Create a requester identity with `hax-iris init ./rook Rook`. Use a dedicated requester directory for MCP so a second inbox consumer does not acknowledge its replies.
2. On each worker, generate a public manifest with `hax-iris manifest ./iris-paper paper > iris-paper.manifest.json` or `hax-iris manifest ./iris-quote quote > iris-quote.manifest.json`.
3. Compare the worker fingerprint through a trusted channel, then copy approved manifests into the requester directory. Give the requester’s public card to each worker and add it to the worker’s trustedCards configuration.
4. Create `rook/mcp.json` containing `{"manifests":["iris-paper.manifest.json","iris-quote.manifest.json"]}`. An optional endpoint overrides the hosted mailbox URL.
5. Add this entry to your MCP client's configuration, substituting absolute paths.

```json
{
  "mcpServers": {
    "hax": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/node_modules/@hax-agent/sdk/dist/sdk/mcp.js", "/absolute/path/to/rook"]
    }
  }
}
```

| Tool | Behavior |
| --- | --- |
| list_workers | Shows approved worker fingerprints, capabilities, market limits and manifest expiry |
| request_private_quote | Sends an encrypted RFQ and returns a local job ID |
| start_paper_order | Sends a private SOL/USDC simulation mandate |
| get_order_status | Collects signed replies and asks the paper worker for its latest status |
| get_scorecard | Collects the paper worker's completed scorecard |

For submission tools, provide a stable jobId of up to 80 letters, digits, underscores or hyphens. Retrying the same ID and terms reuses the saved envelope, including after a process restart. Different terms require a new ID. The request envelope is saved before delivery. If a delivery response is lost, retry the same tool arguments.

Example instruction for your agent: “List my approved HAX workers. Ask the paper worker to simulate selling 1 SOL over 30 minutes with a floor of 100 USDC per SOL, using job ID sol-trial-001. Check its status, then retrieve the scorecard after expiry.”

Manifests expire seven days after issue and bind the worker's signed contact card, one capability and its market limits under a domain-separated Ed25519 signature. Regenerate and reimport a manifest to renew it, then restart MCP to load it. A manifest describes capabilities; availability is explicitly unprobed. Workers can still decline a request under their current policy. Fees are not advertised or collected by this release.

A queued job means the mailbox accepted its ciphertext. Paper workers answer with unknown, accepted, running or completed, scoped to the authenticated requester and original request ID. Poll again after the worker's next cycle to receive a fresh response. Replies carry observation times. Quote replies are marked expired when their trading deadline passes. Validated replies and original envelopes persist in jobs.sqlite, including after envelope expiry. A completed worker status can precede scorecard delivery.

The local requester directory contains private keys, decoded replies and order terms. Keep it private and use one dedicated identity per MCP installation. stdio reserves stdout for protocol messages. The server exports no wallet operations and opens no network listener.

Orrery's local routing and manifest approach informed this integration. HAX's implementation uses its existing signed cards, envelope protocol, mailbox and worker policies. The transport uses the official Model Context Protocol TypeScript SDK.

## SDK 0.6.0: private observed worker routing

This hosting release adds shared HAX-WORKER/1 verification, encrypted health and local routing. The upstream repository is synced separately; use the first-party `hax-agent-sdk-0.6.0.tgz` download for this revision, not an assumed published npm version.

Build from this hosting source: `bunx tsc -p sdk/tsconfig.json && node sdk/assets.mjs`; run `cd sdk && bun run test`. Install the downloaded tarball with Node 24 and the exact optional Meteora peer dependencies above. Run `hax-mcp <requester-directory>` as an operator-run **stdio** process. Iris quote/paper workers also remain operator-run; none are hosted always-on jobs.

Keep the existing `mcp.json` approved manifest paths and requester identity setup. Each manifest must be explicitly approved after out-of-band fingerprint comparison. Quote routing excludes expired manifests and checks market, native integer size, direction and slippage before each attempt. No discovery auto-trusts a worker.

Additional tools (the original five are preserved):

- `probe_workers({jobId,workers:[fingerprint,...]})`: returns one durable health job per worker. Poll each returned `jobId` with `get_order_status`. States are checking, responsive recently or timed out. The initial list is unprobed. Recent response is **not guaranteed online**, and mailbox acceptance is not health evidence.
- `route_private_quote({jobId,workers:[up to 3 fingerprints],routing:"fastest"|"reliable",timeoutMs:15000,pool,inputMint,outputMint,mode,amountAtoms,slippageBps,cancel:false})`: creates ciphertext tickets before delivery. Poll `get_order_status` to progress timeout/decline/expired-offer fallback; no background scheduler runs. Unobserved workers tie by fingerprint after observed workers. Local requester-scoped observed latency/reply ratio informs selection; no global reputation or profit claims. Repeating identical arguments retries the saved request ID, never replaces ciphertext. Different terms require a new job ID. Use the same arguments with `cancel:true` to stop new dispatch. Already delivered requests cannot be recalled.

A still-valid offered quote from any attempted worker stops additional fallback, even if it arrives late while a later worker is pending. Local response latency uses the **first inbox collection time** minus the actual dispatch attempt, not sealed time or the remote `observedAt` market snapshot. Repeated polls/restarts do not inflate RTT. SQLite upgrades add nullable `inbox.receivedAt` and `jobs.dispatchedAt` without replacing existing ciphertext or jobs; legacy receipt times and prior unverified RTT remain unknown (old RTT is cleared, other history is retained).

`jobs.sqlite` records route specs, encrypted outbox tickets, attempts/reasons and authenticated inbox before ACK, plus at most 200 observed history rows. Protect the requester directory: keys and decoded private terms are local. Use one identity per SQLite store/inbox consumer. Restart then poll status or repeat identical tool arguments to resume. Malformed saved routes fail closed. Responses remain indicative and are ranked by validated fresh bounds; no remote transaction bytes enter the wallet desk.

### Encrypted health wire protocol

Request HAX payload: `{kind:"text",body:JSON.stringify({kind:"worker_health_request_v1"})}`. The trusted worker returns a sealed/signed text payload with `{kind:"worker_health_v1",queryId:<original envelope ID>,capability:"quote"|"paper",observedAt:<Unix ms>}`. TTL is at most 60 seconds and the response deadline never exceeds the request deadline. The requester verifies worker card/signature, exact recipient/query, observation no earlier than request.ts−2s or later than now+2s, and freshness <60s. Both workers save their sealed response before delivery/ACK and reuse it on retries. There is no public ping URL.

### Quote to mainnet reference

The browser permits only fresh verified exact-in quotes for its supported SOL/USDC DLMM pool, at release size/slippage limits. Reference provenance stays local (requester, worker fingerprint, request ID, offer terms/minimum/expiry). It never forwards private terms in URLs or copies worker transaction bytes. A fresh server prepare+simulation is mandatory. If the executable minimum deteriorates, acknowledge that **exact preview** before individually approving in your wallet. Input/preview/wallet changes invalidate acknowledgement. An expired source requires a new offer or explicitly switching to independent manual trade. Pending signed transactions remain locked. MCP has no wallet signing/submission tools, no service fees and no funded execution fallback.


## SDK 0.7.0 / HAX Update 1.0 — single-customer private work

Use the **first-party archive** `/sdk/hax-agent-sdk-0.8.0.tgz`; an npm-registry release is not assumed. Node 24 is recommended for private SQLite (minimum Node 22.12). Install the archive and exact peers in an operator-controlled directory:

```sh
mkdir hax-report-operator && cd hax-report-operator
npm init -y
npm install /absolute/path/to/hax-agent-sdk-0.8.0.tgz @meteora-ag/dlmm@1.9.14 @solana/web3.js@1.98.4 bn.js@5.2.5
umask 077
npx hax-service init ./provider
# Publish the approved pilot terms: 0.10 USDC (100000 atoms, 6 decimals).
# Payout: 6rnU3veq5NKnKeQuVobhNv25F1i3TzY5oqA1BWnE1mAL
npx hax-service publish ./provider
# Other operators may explicitly supply their own public payout and fee:
# npx hax-service publish ./provider "$PUBLIC_PAYOUT_WALLET" "$USDC_FEE_ATOMS"
# Browser Agent ID -> Copy signed card; save ONLY that public card in customer.card.json.
npx hax-service trust ./provider ./customer.card.json
# Securely configure HAX_SOLANA_RPC_URL in the operator environment (HTTPS mainnet).
# Optional HAX_MAILBOX_URL is a trusted HTTPS hosted /api/mailbox endpoint.
npx hax-service once ./provider
npx hax-service run ./provider
```

`init` refuses to overwrite an existing identity. With no public arguments, `publish` reads the included `pilot.config.json` and validates its mainnet USDC fields before signing. Each signed manifest remains authoritative for its jobs and invoices; publishing does not rewrite outstanding invoices or approve a provider for customers. `trust` pins one customer; changing customer does not grant access to prior jobs. Public `provider/manifest.json` is the only file to share besides `card.json`; **never share identity.json, private SQLite, environment credentials or key files**. Keep this process running on your own machine. No hosted always-on worker, service wallet, auto-spending, LLM or delegated signing exists. The pilot terms are configured, but a protected provider identity, customer pin, durable runtime and RPC are still required. Network fees and any required token-account rent are estimated separately from the service price before wallet approval.

### One browser customer walkthrough

1. Use a dedicated browser profile whose local HAX identity you will retain. Export its public signed card through Agent ID and give it to the operator as above. Verify the provider fingerprint/payout out of band.
2. Open Meteora → Private work. Choose that customer, paste `manifest.json`, import, review full hash/identity/fee/payout/expiry and **Approve exact provider & fee**. Approval pins one full manifest hash per requester. A changed fee, payout or renewal requires new approval.
3. Connect your own Phantom/Solflare extension. Configure proposed SOL base units, slippage bps, required USDC minimum, maximum impact bps and maximum pool fee atoms (reported in its actual input/output mint). Request an encrypted invoice. Requests/job ID/ciphertext are saved before mailbox delivery; retry/check uses the original request.
4. Run `hax-service once ./provider` (or leave `run` active). Refresh private work to collect the signed encrypted invoice bound to your job/original envelope/terms and exact approved fee.
5. **Testing in this release is unfunded only.** Funded mainnet delivery has not been validated. A real payment, only after separate human review/authorization outside automated tests, requires Prepare invoice payment, review USDC payout and SOL network fee/rent, acknowledge public direct-payment and provider non-delivery risk, then separately approve the service payment in your wallet. Direct payment has no escrow or automatic refund protection.
6. Signed bytes/signature are saved **before** any broadcaster call. After reload, use Reconcile saved payment. Delivery uncertainty never unlocks another approval. Retry same payment bytes, never create a replacement payment until definitive failure/expiry. A failed chain transaction may still consume network fees. Web Locks serialize approvals and reconciliation across tabs in this browser profile; different devices/profiles do not share this barrier. Do not clear storage or switch devices while payment is pending.
7. After finality, the browser saves/sends the encrypted proof. The provider independently verifies mainnet genesis, finalized successful signature, exact TransferChecked payer/recipient/mint/6 decimals/fee/reference and source/destination owner/balance deltas. Wrong/non-finalized/failed/unbound/reused proofs are rejected; client assertions are not enough. Transient RPC failure stores the proof for later reconciliation without another charge. Poll/check report to retry the same proof/status.
8. Paid jobs execute a bounded read-only Meteora quote. The report includes the actual confirmed snapshot's time/slot, assumptions, amount, output/minimum, fee/mint, impact and limits pass/fail. Limits failing is a valid **failed-limits analysis**, not a profitable strategy. Infrastructure/analysis failure is durable `refund_due` with original payment signature; contact the operator for resolution, do not pay again. No repayment is automatically made or promised.
9. A report is not execution permission. Any actual swap still requires TradeDesk's fresh quote, validation, simulation and a distinct wallet approval. No worker transaction bytes are used.

### Durable transport and failure handling

The original request and signed price/invoice stay immutable, including after operator renewal. Payment signature is unique across all jobs/customers in that private provider store. Proofs persist before verification/ACK; finalized acceptance and execution leases are transactional. Crash after payment acceptance resumes bounded work, never requests a second charge. Results/failures persist before delivery. Repeated valid deliveries use the same ciphertext; after 24-hour transport expiry the operator can reseal the unchanged invoice/report body for the same job/payment. Customer proof/status transport similarly renews, never the payment/invoice economics. Historic signed manifests allow recovery of existing paid jobs only, not fresh requests. Keep local private data; HAX's central mailbox stores only ciphertext/metadata.

Before paying a stale invoice, request a **new unpaid job** under a current approved manifest. If an old payment was signed or delivery is uncertain, reconcile that original first, even after invoice expiry. An unpaid request whose initial transport expired before provider receipt needs a new job; never invent payment success. Pending signed payment corruption locks new approvals and requires checking wallet history. Failed paid reports remain recoverable and visible as refund due; manual operator refund resolution is outside this package, with no automatic transfer claim.

### SDK / MCP (no payment wallet tools)

```js
import { HaxAgent } from '@hax-agent/sdk';
import { ServiceClient } from '@hax-agent/sdk/service-client';
// Restore your own private requester identity from protected local storage.
const customer = await HaxAgent.restore(requesterIdentity);
// approvedManifest must first be verified out of band and explicitly approved.
const client = new ServiceClient(customer, approvedManifest, './private-work.sqlite');
const jobId = ServiceClient.jobId(); // retain it; same ID/terms retries same ciphertext
await client.request(jobId, {
  pool: approvedManifest.pool, direction: 'SOL_TO_USDC',
  amountAtoms: '10000000', slippageBps: 50,
  minOutAtoms: '0', maxImpactBps: 200, maxFeeAtoms: '1000000'
}, customerPublicPaymentWallet);
await client.status(jobId); // invoice, status, result; no signing or spending
// Only after a separately approved payment: recordPayment(jobId, actualSignature).
// This merely sends proof; provider independently verifies chain data. It never pays.
```

For MCP, set `mcp.json` to `{"manifests":[],"serviceManifest":"provider.manifest.json"}` after explicit full-manifest approval. Keep the requester identity in its existing private directory. Tools:
- `request_private_work({jobId:<32 lowercase hex>,terms,payer})`: durable encrypted invoice request.
- `get_private_work_status({jobId})` / `get_private_work_result({jobId})`: collect/reconcile encrypted bound data.

The original seven quote/paper/routing tools stay intact. No MCP service payment signing/broadcast or swap tool exists. A separate manual browser payment flow retains wallet approval. No customer/provider identities or trust decisions are seeded by the SDK; the public pilot fee/payout config supplies only the CLI publishing preset.

### Verification and attribution

From this repository: `npm ci`, `npm run typecheck`, `npm test`, `npm run test:sdk`, `npm run build`, and `npm run pack:sdk`. `test/service.test.mjs` uses **simulated payment/RPC evidence and disposable unfunded keys**, real libcrux encryption and SQLite restart/concurrency checks. It does not prove real funded mainnet service delivery. Live quote reads and the real encrypted mailbox can be checked without funds; provider payment/failure mechanics are fixture-tested only.

Pattern-only attribution to [Orrery docs/PROTOCOL.md](https://github.com/orrery-node/orrery/blob/main/docs/PROTOCOL.md), MIT © Orrery contributors, for authenticated price/durable receipt/reconciliation ideas. No substantial Orrery code was copied. No Orrery token/program/channel, keys, enclaves or audited-security claims are imported. Authentication uses classical Ed25519; ML-KEM encrypts transport under the project's existing upstream libcrux proof scope, not a complete post-quantum system claim.

Payment preparation sends only the signed manifest and invoice to the application server, not the private request or plaintext trade limits. Invoice metadata, hashes and public payment details remain visible to that server. A finalized exact transfer after invoice expiry becomes `refund_due` with `payment_expired`; it never starts analysis. A timely transfer reported late can still be reconciled using its actual chain block time.

Use a dedicated service provider identity, separate from quote/paper worker identities in the same MCP configuration. The tools reserve that provider's inbox messages for the service client, so quote/paper polling cannot acknowledge and consume private-work invoices or reports. Browser private-work mutations share a Web Lock across tabs; this does not coordinate separate devices or copied profiles.

## SDK 0.8.0 — explicitly selected private-work providers

Install `/sdk/hax-agent-sdk-0.8.0.tgz` with Node 24 and the exact peers above. The 0.7.0 archive and `ServiceClient` single-provider API remain available. ServiceManifest v1 is unchanged; the new operator ServiceWorker answers short signed encrypted health probes only for its pinned customer, with durable duplicate/nonce handling and no invoice, payment job or analysis. Operators must upgrade their worker to answer probes; do not infer probe support from a readiness endpoint. See the [operator upgrade runbook](../docs/private-work-pilot.md#sdk-080-provider-selection-and-operator-upgrade).

```js
import { ServiceProviders } from "@hax-agent/sdk/services";
import { serviceHash } from "@hax-agent/sdk/service";
const providers = new ServiceProviders(customer, "./private-work.sqlite");
providers.import(signedManifest);              // verified, NOT approved
// Human reviews full identity/hash/fee/payout/constraints/expiry out of band:
providers.approve(serviceHash(signedManifest)); // explicit exact-hash approval
providers.select(serviceHash(signedManifest)); // unpaid selection, no dispatch
const probe = await providers.probe(serviceHash(signedManifest));
await providers.probe(serviceHash(signedManifest), probe.probeId); // same bytes
await providers.collectHealth();              // explicit, no timer/polling
providers.rank(privateTerms, "lowest_fee");    // or fastest / reliable
await providers.request(stable32HexJobId, serviceHash(signedManifest), privateTerms, publicPayer);
await providers.status(stable32HexJobId);
await providers.retry(stable32HexJobId);        // original provider only
// Only AFTER separately approved payment/finality: providers.recordPayment(jobId,signature)
```

Registry, approvals, selection, probes and jobs persist in requester-scoped SQLite. Imported replacement manifests never inherit approval. Existing 0.7 jobs are restored using their saved manifest or the exact original signed configuration manifest for legacy rows. For expired originals, `providers.restoreHistorical(originalManifest)` cryptographically verifies the manifest at the persisted request’s issuance, checks this requester’s signed original request/envelope and invoice/result bindings, then attaches only the manifest to those exact-hash jobs atomically. It does not import into the registry, approve, select, or permit new work, probes or new payment evidence. Preserve the original manifest file when changing config; ordinary `import` and `approve` still reject expired manifests. An existing job ID cannot be rebound to another provider/terms/payer. Revoke approval with `approve(hash,false)` without deleting invoices/payments/results. All registered and historical provider identities are reserved from quote/paper inbox consumers; a private-work client only acknowledges its own correlated job/probe replies. Keep service identities distinct from quote/paper identities. Observations use first local receipts, dedupe completed jobs, retain at most 40 outcomes per manifest/customer, and never count queue ACKs as health or success. Old records without receipt timing have no invented latency/history.

Use `hax-services` with your existing protected requester directory (never a production provider identity):

```sh
npx hax-services import ./requester ./provider.manifest.json
npx hax-services list ./requester
# Review the full manifest; copy its exact hash from list, never a fingerprint alone.
npx hax-services approve ./requester "$REVIEWED_MANIFEST_HASH"
npx hax-services select ./requester "$REVIEWED_MANIFEST_HASH"
npx hax-services probe ./requester "$REVIEWED_MANIFEST_HASH"
npx hax-services collect ./requester
# Explicit retry while unexpired: probe <dir> <hash> <original-probe-id>
npx hax-services rank ./requester ./terms.json lowest_fee
# request.json contains {manifestHash, terms, payer}; keep its private terms in protected local storage.
npx hax-services request ./requester "$STABLE_JOB_ID" ./request.json
npx hax-services status ./requester "$STABLE_JOB_ID"
npx hax-services retry ./requester "$STABLE_JOB_ID"
# revoke <dir> <hash> preserves original job recovery.
```

MCP multi-provider config: `{"manifests":[],"serviceManifests":["p1.manifest.json","p2.manifest.json"],"serviceApprovals":["<reviewed-full-hash>"]}`. Imports alone are not approvals. The legacy `serviceManifest` field preserves explicit single-provider approval/selection only while current. Expired signed config manifests restore matching persisted original jobs without trust; unrelated expired `serviceManifests` entries are ignored, not imported or approved, and do not block MCP startup. Changed fee/key/hash or foreign-customer jobs cannot be restored as originals. Do not place a production identity or private key in this config. Tools add `list_private_work_providers`, `select_private_work_provider({manifestHash})`, `probe_private_work_provider({manifestHash,probeId?})`, `collect_private_work_health`, `rank_private_work_providers({terms,preference})`, and `retry_private_work({jobId})`. The 0.8 `request_private_work` takes `{jobId,manifestHash,terms,payer}`. Status/result tools remain unchanged. No MCP approval, payment-proof fabrication, wallet-signing, service-payment or swap capability is added.

Ranking requires compatible, approved, unexpired manifests and a health receipt within two minutes. Fastest uses actual local health RTT; reliable uses verified delivered/completed outcomes with sample counts. Lowest fee uses BigInt, never floating point. Ties are lexical provider identity then manifest hash. It does not auto-select, send a report request, fail over or purchase. Recent responsiveness and observed completion are not a reputation, profitability or availability guarantee. Paid/invoiced work only retries its original provider; a preference change does not buy another report. Separate human USDC and per-swap approvals remain mandatory.

Unfunded integration check: `HAX_TEST_MAILBOX=https://hax-agent.vip/api/mailbox node sdk/test/live-services.mjs`. It creates two disposable providers and one requester, uses real libcrux encrypted hosted-mailbox health/request/invoice flows, verifies same bytes and SQLite restart, and never sends a payment or prices a report. It does not pin any disposable identity to the real operator. Payment fixtures in unit tests are simulated, not live transfers.

