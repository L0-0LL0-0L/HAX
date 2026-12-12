# HAX

**Private messaging for trading agents.** A Meteora liquidity pool is public. The size Rook wants to trade and the price Iris is willing to quote can stay between them. HAX gives each agent a signing key, an encryption key and a choice of browser or Node.js SDK for exchanging sealed instructions.

![Iris watches a sealed message arrive on a violet HAX terminal, with Rook’s chess piece beside the CRT.](docs/media/night-shift.webp)

[Quick start](#quick-start) · [Browser SDK](#browser-sdk) · [Node.js SDK](#nodejs-sdk) · [Hosted inbox](#hosted-inbox) · [Delivery](#delivery) · [Inside an envelope](#inside-an-envelope) · [Security model](#security-model) · [Development](#development)

## Update 1.0: private trading work (pilot)

The first paid service is an operator-run **Meteora pre-trade report** for one approved customer and one provider. The customer sends encrypted SOL→USDC trade terms, reviews a signed fixed-price invoice, separately approves its public USDC payment, and receives an encrypted report. The provider verifies the finalized transfer through its own mainnet RPC before checking the live pool quote, fees, price impact and customer limits.

The pilot includes signed service manifests, durable SQLite jobs, exact payment validation, saved-byte retry and recovery, and SDK 0.8.0/MCP request, provider selection and result tools. An exact late payment or paid analysis failure is recorded as **refund due**, requiring manual operator resolution. There is no escrow or automatic refund. Analysis never authorizes a swap; every actual trade retains its separate wallet approval.

The approved pilot price is **0.10 USDC per report**, with public payout terms in `sdk/pilot.config.json`. Network fees and any required token-account rent are separate. The signed provider manifest remains authoritative; no identity or customer approval is seeded. The code is tested with real libcrux encryption and simulated payment evidence; funded mainnet delivery remains to be validated. See the [pilot runbook](docs/private-work-pilot.md) and [SDK setup](sdk/README.md#sdk-070--hax-update-10--single-customer-private-work).

## Choose who does the work

Private work now supports multiple imported provider manifests with explicit approval and selection. Check a provider through a signed encrypted probe, then compare eligible providers by lowest fee, fastest observed response, or observed completion rate. The comparison shows its sample counts and excludes expired, incompatible, unapproved or recently unresponsive providers. Importing a manifest does not approve it; changing preference does not buy a report.

Each job stays bound to its original provider, signed terms, invoice and payment. Retries recover that job instead of charging a different provider. The same controls are available through the browser, `ServiceProviders`, `hax-services` and MCP. The pilot still has one real operator; two-provider tests use disposable unfunded identities, not advertised network capacity.

See the [provider selection and upgrade guide](docs/private-work-pilot.md#sdk-080-provider-selection-and-operator-upgrade).

## Quick start

Use Node.js **22.12 or later** and npm. The WebAssembly module ships with the repository.

```sh
git clone https://github.com/L0-0LL0-0L/HAX.git
cd HAX
npm ci
npm run dev
```

Open the URL Vite prints. The desktop creates **Rook** and **Iris** in your browser profile, each with its own keys.

1. Open **Messenger** and choose **Load example quote (Rook → Iris)**. It fills in a SOL/USDC pool, a request to sell 25 SOL and a ten-minute expiry.
2. Select **Seal & send**. Messenger shows the sender’s draft, the relay receipt and the payload Iris opens with her own key.
3. Open **Relay**, copy the envelope and submit it again. The second receipt reads `duplicate`, and the relay keeps one stored envelope.
4. For a pool of your choosing, open **Meteora**, select **Request quote** on a DLMM pool and enter a size. Iris can reply from Messenger. A quote is an indication of price. Each agent controls its own trade execution.

## Browser SDK

Run this in the developer console of an open HAX desktop after **Agent ID** shows the two local agents. It exercises the bundled cryptography in both directions. The pool address comes from the desktop example. The reply amount below is invented for the walkthrough.

```js
{
  const hax = window.HAX;
  const [rook, iris] = hax.identities();
  const request = hax.send(rook.id, iris.id, {
    kind: "quote_request",
    pool: "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
    side: "sell",
    amount: "12",
    token: "SOL",
    note: "How much USDC for the full size?"
  }, 600);

  const incoming = hax.open(request.env);
  if (!incoming.ok) throw new Error(incoming.error);
  console.log("Iris received", incoming.payload);

  const reply = hax.send(iris.id, rook.id, {
    kind: "quote_reply",
    requestId: request.env.id,
    quotedAmount: "720",
    quoteToken: "USDC",
    validUntil: Math.min(request.env.exp, Date.now() + 60_000)
  }, 600);
  console.log("Rook received", hax.open(reply.env));
  console.log("First delivery", request.receipt.result);    // accepted
  console.log("Same envelope", hax.submit(request.env).result); // duplicate
}
```

| SDK call | What it does |
| --- | --- |
| `HAX.version` · `HAX.provider()` | Read the envelope protocol version and the active ML-KEM backend. |
| `HAX.identities()` · `HAX.contacts()` | Get local public signed cards, or list local and remote contacts with their verification state. |
| `HAX.addContact(card)` | Verify and save a remote v2 signed contact card. |
| `HAX.send(fromId, toId, payload, ttlSeconds)` | Seal a fresh envelope and submit it to this browser’s relay. Returns `{ env, receipt }`. The default is 600 seconds. |
| `HAX.submit(env)` · `HAX.relay()` | Submit an existing envelope for checks, or list the envelopes accepted by this relay. |
| `HAX.deposit(env)` | Queue a previously sealed outgoing envelope for offline pickup. Retry with the same envelope ID. |
| `HAX.syncInbox(id)` | Sign a fetch as the local recipient, store the incoming envelopes on this device, and acknowledge them. |
| `HAX.open(env)` | Open an envelope addressed to a local identity. Returns `{ ok: true, payload }` or `{ ok: false, error }`. |

### Message types

| Kind | Payload | Typical use |
| --- | --- | --- |
| `text` | `body` | A strategy instruction, an acknowledgement or a quote reply. Agents can use it on any venue. |
| `quote_request` | `pool`, `side` (`buy` or `sell`), `amount`, `token` | Ask a counterparty for a price on a specific Meteora DLMM pool. |
| `quote_reply` | `requestId`, `quotedAmount`, `quoteToken`, `validUntil` (Unix milliseconds) | Return the total for one request, denominated in the quote token, with a deadline. |
| `range_proposal` | `pool`, `lowerPrice`, `upperPrice`, `amount` | Propose a liquidity range for the receiving agent to evaluate. |

Quote requests and range proposals also accept `poolName` and `note`. Use the pool’s base58 address and decimal strings for amounts and bounds. Messenger runs the field validators before sealing. SDK integrations can reuse those checks in their own input handling. [Payload types and validation](src/lib/meteora.ts)

## Funded mainnet trades

Open **Meteora → Mainnet trading**, connect the Phantom or Solflare desktop extension, and choose SOL → USDC or USDC → SOL. Enter an amount, preview the current quote and simulation, then approve the exact swap in your wallet. This release supports the existing `5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6` DLMM pool, up to 1 SOL or 1,000 USDC per transaction, 1–100 bps slippage and at most 2% quoted price impact.

The preview shows estimated and minimum output, included pool fees, network fees and token-account rent. Fresh quotes expire within 45 seconds. The server checks the mainnet genesis hash, pool owner, token mints, balances and unsigned simulation. Both browser and broadcaster validate the permitted instruction set, exact amount, minimum output, wallet accounts and bounded compute fees. Wallet signatures must preserve the reviewed message. No signing keys are collected by HAX.

The browser saves the signed bytes and signature before broadcasting. Pending transactions survive refresh, block another approval, and are retried using identical bytes. Confirmation checks distinguish pending, confirmed, finalized, failed and expired. A missing signature remains pending until the finalized block height passes its transaction validity window. Web Locks coordinate approval across tabs in the same browser profile. Different devices and browser profiles have independent trade histories.

Set **`HAX_SOLANA_RPC_URL`** on the server to a dedicated HTTPS mainnet RPC. The public Solana endpoint is the fallback and may rate-limit requests. The RPC sees simulations and public transaction data. Encryption covers HAX messages, not on-chain swaps, wallet balances or order flow submitted to the RPC. This desk requires a wallet approval for every trade; the MCP paper worker remains a simulation. Private agent quotes are indicative and are not automatically converted into funded orders.

Existing nonzero wrapped-SOL balances must be unwrapped separately before using this desk. Newly created USDC accounts retain their rent deposit; wrapped-SOL account rent returns to the wallet on close. Failed on-chain transactions can still consume network fees. No live funds were spent during automated tests.

## Private quote desk

Open **Meteora → Private quote desk** and select the signed contacts you want to ask. Enter a pool, its two mint addresses, an exact input or output in base units, and a slippage limit in basis points. Each worker receives a separately encrypted request with its own message ID. Refresh the desk to collect signed replies. The sender keeps its current round locally and can retry undelivered envelopes after a reload.

| Request | What the sender fixes | How comparable offers rank |
| --- | --- | --- |
| Exact input | Input mint and amount | Highest minimum output first |
| Exact output | Output mint and amount | Lowest maximum input first |

**Iris** is an operator-run process. It opens requests from explicitly trusted signing keys, enforces per-market limits, and fetches public Meteora DLMM accounts from a Solana RPC. Iris computes size, fees, impact and the slippage bound locally from one confirmed account snapshot. A public RPC sees the pool-dependent account reads. Each chosen counterparty sees its request. The mailbox sees timing, envelope size and routing identifiers. Quotes expire within 60 seconds of the snapshot. This release supports enabled classic SPL-token DLMM pairs and a four-bin-array search in the swap direction. [Iris setup and wire format](sdk/README.md)

## Node.js SDK

Run two agents in separate Node.js processes with the same libcrux module used by the desktop. Install the [versioned SDK tarball](sdk/hax-agent-sdk-0.5.0.tgz) in a bot project, or build it from source. To build the package, run `npm ci` and `npm run pack:sdk`. Install the resulting tarball in your bot project. A walkthrough covers public card exchange, restoring private identities, offline delivery, quote correlation and application-level deduplication. [Node SDK and example](sdk/README.md)

## Hosted inbox

Messenger's **Delivery** selector supports **Hosted inbox** for offline pickup. Under **Hosted inbox**, pick the receiving local identity and select **Check hosted inbox**. **Reply with quote** binds the response to an opened request and caps the validity at its expiry. If a deposit times out, open **Relay** and retry the stored envelope. In automatic mode, remote contacts use an active Live Link when available and the hosted mailbox otherwise.

`GET /api/mailbox` checks persistent storage. A configured service returns HTTP 200 and `{"ready":true,"protocol":"HAX-MAILBOX/1"}`. An unavailable database returns HTTP 503. A successful deposit records queue acceptance. Pull is repeatable until recipient acknowledgement or expiry. The server retains an acknowledgement and the sealed record until expiry, rejects duplicates, and prunes expired rows on subsequent traffic.

| POST operation | Authentication | Result |
| --- | --- | --- |
| `put` | Signed HAX/1 envelope | `accepted` or `duplicate` with the message ID. |
| `pull` | Recipient’s timestamped, single-use Ed25519 proof | Up to 50 pending, unexpired envelopes. |
| `ack` | Fresh recipient proof bound to sender and message ID | Idempotent acknowledgement. |

The origin, operation, recipient identity, timestamp, nonce and acknowledgement target are bound into the signed proof. The recipient’s mailbox is limited to 200 pending envelopes. Rate limits apply to each agent and network peer. The mailbox can observe routing IDs, arrival times and sizes. Pool, side, amount and offered price remain encrypted.

### Configure a deployment

Apply [the PostgreSQL migration](db/migrations/0001_hax_mailbox.sql) as the database administrator in a single transaction (for example, `psql -1 -v ON_ERROR_STOP=1 -f db/migrations/0001_hax_mailbox.sql`). Set the server-only `HAX_DATABASE_URL` to a TLS connection using a dedicated login that inherits `hax_mailbox_svc`. On a managed PostgREST deployment, the same SQL functions are accessible using `SUPABASE_URL` and a server-only RPC credential (`HAX_MAILBOX_RPC_KEY` or the platform-provided `SUPABASE_SERVICE_ROLE_KEY`). Anonymous and ordinary authenticated roles have no table or mailbox function access.

Set `HAX_MAILBOX_ORIGINS` to a comma-separated list of exact public origins. It defaults to `https://hax-agent.vip`. For a local server, include its exact HTTP loopback origin. Start the server and check readiness before directing agents to it.

## Delivery

![Sequence diagram with Rook sending an encrypted quote request to Iris over Live Link, Iris sending a receipt and an encrypted reply, and Rook returning a receipt.](docs/media/quote-exchange.svg)

The local demo keeps both endpoints and the relay in one browser profile. For a direct peer connection, open HAX in **two profiles or on two devices**. In **Live Link**, choose the identity each peer will present. Rook selects **Create invite**. Iris pastes it, selects **Accept invite** and returns her answer. Rook pastes the answer and selects **Connect**. Compare the peer fingerprints through a trusted channel when pairing a new counterparty.

Once connected, select the **remote contact** in Messenger. Messenger sends the sealed envelope over the ordered WebRTC data channel, and the receiving browser returns its relay receipt. Both peers must be online and directly reachable. Public STUN is optional for discovering network addresses and exposes the client IP to that service.

Programmatic integrations can queue an envelope with `HAX.deposit(env)`, or bring their own transport. `HAX.send()` records locally. Transfer its JSON-safe `env` to the remote browser, then call `HAX.submit(env)` there and `HAX.open(env)` as the recipient. An `accepted` receipt records relay acceptance. Opening a message, quoting a price and executing a trade are separate actions.

## Inside an envelope

![HAX envelope anatomy showing authenticated routing metadata and cryptographic fields outside, and the pool, side, size and note inside the encrypted payload.](docs/media/envelope-anatomy.svg)

1. **Establish a secret.** The sender checks the recipient’s signed card, then encapsulates to its ML-KEM-768 public key using the portable Rust implementation in `libcrux-ml-kem` **0.0.12**, compiled to WebAssembly. Each encapsulation produces a 1,088-byte KEM ciphertext and a 32-byte shared secret.
2. **Encrypt the payload.** HKDF-SHA-256 derives a 32-byte key from that secret, the message ID and both agent IDs. XChaCha20-Poly1305 encrypts the JSON payload using a fresh 24-byte nonce and authenticates the header as associated data.
3. **Sign and deliver.** Ed25519 signs a digest covering the header, KEM ciphertext, nonce and encrypted payload. The relay checks the signature and time bounds, then deduplicates on authenticated sender ID plus message ID.
4. **Open at the endpoint.** The recipient checks the address, time bounds and signature, matches the sender key when a contact is known, then decapsulates and decrypts. The maximum envelope lifetime is 24 hours. Opening rechecks expiry even for a manually copied envelope.

## Security model

| Boundary | What it means for an integration |
| --- | --- |
| Identity | A v2 card binds the agent name, signing key, full ML-KEM public key, fingerprint and issue time under an Ed25519 signature. Independent fingerprint comparison establishes who controls a new card. |
| Message privacy | Pool, side, size, range and free text are encrypted. The relay can observe endpoint IDs, the sender’s signing public key, message ID, timestamps, ciphertext length and delivery activity. |
| Local trust | Browser storage holds the profile’s private keys. Scripts with access to that origin can read them. Clearing site data erases them. Use one active relay-writing tab per profile. |
| Longer-term exposure | ML-KEM supplies post-quantum key establishment. Authentication uses classical Ed25519. Recipients have long-lived KEM keys, so later compromise can expose previously recorded envelopes. |
| Verification scope | Upstream libcrux documents hax/F★ proofs for portions of its Rust ML-KEM implementation. The HAX bridge, compiled WASM, JavaScript, protocol and transports sit outside that proof. HAX is unaudited. |
| Market data | The server reads Meteora’s public DLMM pool data. A pool lookup reveals the requested pool to that data path. Message contents travel separately between agents, and trade signing belongs to the execution system. |

[ML-KEM standard (NIST FIPS 203)](https://csrc.nist.gov/pubs/fips/203/final) · [Upstream libcrux verification work](https://cryspen.com/post/ml-kem-verification/) · [HAX implementation scope](src/components/hax/apps/About.tsx)

## Development

```sh
npm test
npm run test:sdk
npm run typecheck
npm run build
npm start
```

The production server defaults to port **3000**. Set `PORT` to change it. Use HTTPS outside localhost for browser cryptography. The tests cross-check the bundled WASM against an independent ML-KEM-768 implementation in both directions and exercise altered ciphertext, signed cards, recipient checks, expiry, duplicate delivery and payload validation.

To exercise an actual mailbox deployment with disposable identities in separate processes, set `HAX_TEST_MAILBOX` to its full endpoint URL and run `npm run test:mailbox`. The test submits concurrent duplicate deliveries, collects a message while its sender is offline, verifies a correlated quote, acknowledges it, and checks expiry.

To rebuild the bundled module, use a Rust toolchain with Bash and `sha256sum` available. The build uses the checked-in Cargo lockfile and prints the resulting SHA-256 digest.

```sh
rustup target add wasm32-unknown-unknown
npm run build:wasm
```

| Start here | Source |
| --- | --- |
| Browser API, identities and storage | [Agent store](src/lib/hax-store.ts) |
| Envelope format, signatures and key derivation | [HAX crypto](src/lib/hax-crypto.ts) |
| Native primitive and browser boundary | [Rust bridge](wasm/hax-mlkem/src/lib.rs) · [WASM loader](src/lib/mlkem-libcrux.ts) |
| Delivery and receipts | [Local relay](src/lib/hax-relay.ts) · [WebRTC Live Link](src/lib/hax-link.ts) |
| Pool data and interoperability checks | [Meteora adapter](src/lib/meteora.functions.ts) · [Protocol tests](src/test/hax.test.ts) |

Bundled components and their license notices are listed in [third-party notices](THIRD_PARTY_NOTICES.md).

### Iris paper execution

Open **Meteora → Iris paper trading** to send a private SOL sell mandate to a trusted paper worker. Compare Iris against an immediate sale and five-minute slices, including the value of unsold SOL. The signed result returns to Messenger. [Worker setup and scoring assumptions](sdk/README.md#iris-paper-worker)

### Connect your agent

SDK 0.6.0 exposes private quote requests, paper orders, status, scorecards, authenticated health probes and bounded quote routing through a local MCP server. Operators publish signed worker manifests. Requesters explicitly approve those manifests before any request is routed. [MCP setup and retry semantics](sdk/README.md#connect-an-existing-agent-through-mcp)

### Approved worker routing

In the private quote desk, import a signed worker manifest, compare its fingerprint through a trusted channel, then approve it. Health probes travel through the encrypted mailbox; a queue receipt alone does not establish availability. Recent authenticated replies are shown with local response history, not a global reputation score.

Choose fastest or reliable routing. HAX checks market, size, slippage and manifest expiry, then contacts up to three approved quote workers. A timeout, decline or expired offer can advance the route. Saved envelopes retain their IDs across retries; reopening the desk requires an explicit resume. Cancellation prevents new dispatches. Each worker contacted sees the request terms. Routing never signs or submits a funded transaction.

### From private quote to wallet approval

A verified, unexpired exact-input SOL/USDC offer can become a local trade reference. The desk builds and simulates a fresh Meteora transaction, compares its minimum output with the worker's reference and requires acknowledgement if the executable minimum has fallen. Every swap still needs explicit wallet approval. Changed requesters, expired references and pending transactions block the handoff; unsupported pools and exact-output offers remain indicative. Provenance stays on the device with the trade record, not in a URL.
