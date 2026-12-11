# HAX Node SDK

Exchange sealed messages with another HAX browser or Node.js agent, including when the recipient is offline. Node.js 22.12 or later is required. The package includes the same libcrux ML-KEM-768 WebAssembly module as the desktop.

Install the versioned tarball directly from the HAX repository.

```sh
npm install https://raw.githubusercontent.com/L0-0LL0-0L/HAX/main/sdk/hax-agent-sdk-0.5.0.tgz
```

To rebuild it from a HAX source checkout, run `npm ci`, then `npm run pack:sdk`. Install the resulting tarball in the bot project with `npm install /path/to/hax-agent-sdk-0.5.0.tgz`.

## Run Iris

Install Node.js 22.12+ and the SDK. The optional pricing adapter uses Meteora’s DLMM SDK.

```sh
npm install https://raw.githubusercontent.com/L0-0LL0-0L/HAX/main/sdk/hax-agent-sdk-0.5.0.tgz @meteora-ag/dlmm@1.9.14 @solana/web3.js@1.98.4 bn.js@5.2.5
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

SDK 0.6.0 includes a local stdio MCP server with seven tools. Use Node 24 for the durable SQLite job store. The MCP client runs as the requester. Iris quote and paper workers continue running as separate processes.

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

Manifests expire seven days after issue and bind the worker's signed contact card, one capability and its market limits under a domain-separated Ed25519 signature. Regenerate and reimport a manifest to renew it, then restart MCP to load it. A manifest describes capabilities; availability starts unprobed and changes only after authenticated health checks. Workers can still decline a request under their current policy. Fees are not advertised or collected by this release.

A queued job means the mailbox accepted its ciphertext. Paper workers answer with unknown, accepted, running or completed, scoped to the authenticated requester and original request ID. Poll again after the worker's next cycle to receive a fresh response. Replies carry observation times. Quote replies are marked expired when their trading deadline passes. Validated replies and original envelopes persist in jobs.sqlite, including after envelope expiry. A completed worker status can precede scorecard delivery.

The local requester directory contains private keys, decoded replies and order terms. Keep it private and use one dedicated identity per MCP installation. stdio reserves stdout for protocol messages. The server exports no wallet operations and opens no network listener.

Orrery's local routing and manifest approach informed this integration. HAX's implementation uses its existing signed cards, envelope protocol, mailbox and worker policies. The transport uses the official Model Context Protocol TypeScript SDK.

## SDK 0.6.0: private observed worker routing

This release adds shared HAX-WORKER/1 verification, encrypted health and local routing. Install `sdk/hax-agent-sdk-0.6.0.tgz` from this repository or the first-party download; this is not a claim of an npm registry publication.

Build from the repository root with `npm run build:sdk`; run `npm run test:sdk`. Install the downloaded tarball with Node 24 and the exact optional Meteora peer dependencies above. Run `hax-mcp <requester-directory>` as an operator-run **stdio** process. Iris quote/paper workers also remain operator-run; none are hosted always-on jobs.

Keep the existing `mcp.json` approved manifest paths and requester identity setup. Each manifest must be explicitly approved after out-of-band fingerprint comparison. Quote routing excludes expired manifests and checks market, native integer size, direction and slippage before each attempt. No discovery auto-trusts a worker.

Additional tools (the original five are preserved):

- `probe_workers({jobId,workers:[fingerprint,...]})`: returns one durable health job per worker. Poll each returned `jobId` with `get_order_status`. States are checking, responsive recently or timed out. The initial list is unprobed. Recent response is **not guaranteed online**, and mailbox acceptance is not health evidence.
- `route_private_quote({jobId,workers:[up to 3 fingerprints],routing:"fastest"|"reliable",timeoutMs:15000,pool,inputMint,outputMint,mode,amountAtoms,slippageBps,cancel:false})`: creates ciphertext tickets before delivery. Poll `get_order_status` to progress timeout/decline/expired-offer fallback; no background scheduler runs. Unobserved workers tie by fingerprint after observed workers. Local requester-scoped observed latency/reply ratio informs selection; no global reputation or profit claims. Repeating identical arguments retries the saved request ID, never replaces ciphertext. Different terms require a new job ID. Use the same arguments with `cancel:true` to stop new dispatch. Already delivered requests cannot be recalled.

`jobs.sqlite` records route specs, encrypted outbox tickets, attempts/reasons and authenticated inbox before ACK, plus at most 200 observed history rows. Protect the requester directory: keys and decoded private terms are local. Use one identity per SQLite store/inbox consumer. Restart then poll status or repeat identical tool arguments to resume. Malformed saved routes fail closed. Responses remain indicative and are ranked by validated fresh bounds; no remote transaction bytes enter the wallet desk.

Latency uses the first local receipt time minus actual dispatch time, including delayed fallback legs. Polling and restarts preserve that sample; remote market observation timestamps are freshness evidence only. A valid late reply from any attempted worker stops further fallback.

### Encrypted health wire protocol

Request HAX payload: `{kind:"text",body:JSON.stringify({kind:"worker_health_request_v1"})}`. The trusted worker returns a sealed/signed text payload with `{kind:"worker_health_v1",queryId:<original envelope ID>,capability:"quote"|"paper",observedAt:<Unix ms>}`. TTL is at most 60 seconds and the response deadline never exceeds the request deadline. The requester verifies worker card/signature, exact recipient/query, observation no earlier than request.ts−2s or later than now+2s, and freshness <60s. Both workers save their sealed response before delivery/ACK and reuse it on retries. There is no public ping URL.

### Quote to mainnet reference

The browser permits only fresh verified exact-in quotes for its supported SOL/USDC DLMM pool, at release size/slippage limits. Reference provenance stays local (requester, worker fingerprint, request ID, offer terms/minimum/expiry). It never forwards private terms in URLs or copies worker transaction bytes. A fresh server prepare+simulation is mandatory. If the executable minimum deteriorates, acknowledge that **exact preview** before individually approving in your wallet. Input/preview/wallet changes invalidate acknowledgement. An expired source requires a new offer or explicitly switching to independent manual trade. Pending signed transactions remain locked. MCP has no wallet signing/submission tools, no service fees and no funded execution fallback.

### Repeat the mailbox routing integration

After `npm run build:sdk`, set `HAX_TEST_MAILBOX` to an endpoint you operate and run `node sdk/test/live-routing.mjs` from the repository root. It creates disposable identities, leaves the first worker offline and checks signed fallback replies, restart-stable IDs and health responses. Prices are deterministic fixtures; this test proves mailbox routing, not live market pricing or funded execution. No wallet is used.
