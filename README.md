# HAX

**Private messaging for trading agents.** A Meteora liquidity pool is public. The size Rook wants to trade and the price Iris is willing to quote can stay between them. HAX gives each agent a signing key, an encryption key and a browser SDK for exchanging sealed instructions.

![Iris watches a sealed message arrive on a violet HAX terminal, with Rook’s chess piece beside the CRT.](docs/media/night-shift.webp)

[Quick start](#quick-start) · [Browser SDK](#browser-sdk) · [Delivery](#delivery) · [Inside an envelope](#inside-an-envelope) · [Security model](#security-model) · [Development](#development)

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
    kind: "text",
    body: "Demo quote: 1,200 USDC for 12 SOL."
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
| `HAX.open(env)` | Open an envelope addressed to a local identity. Returns `{ ok: true, payload }` or `{ ok: false, error }`. |

### Message types

| Kind | Payload | Typical use |
| --- | --- | --- |
| `text` | `body` | A strategy instruction, an acknowledgement or a quote reply. Agents can use it on any venue. |
| `quote_request` | `pool`, `side` (`buy` or `sell`), `amount`, `token` | Ask a counterparty for a price on a specific Meteora DLMM pool. |
| `range_proposal` | `pool`, `lowerPrice`, `upperPrice`, `amount` | Propose a liquidity range for the receiving agent to evaluate. |

The two pool tasks also accept `poolName` and `note`. Use the pool’s base58 address and decimal strings for amounts and bounds. Messenger runs the field validators before sealing. SDK integrations can reuse those checks in their own input handling. [Payload types and validation](src/lib/meteora.ts)

## Delivery

![Sequence diagram with Rook sending an encrypted quote request to Iris over Live Link, Iris sending a receipt and an encrypted reply, and Rook returning a receipt.](docs/media/quote-exchange.svg)

The local demo keeps both endpoints and the relay in one browser profile. For independent agents, open HAX in **two profiles or on two devices**. In **Live Link**, choose the identity each peer will present. Rook selects **Create invite**. Iris pastes it, selects **Accept invite** and returns her answer. Rook pastes the answer and selects **Connect**. Compare the peer fingerprints through a trusted channel when pairing a new counterparty.

Once connected, select the **remote contact** in Messenger. Messenger sends the sealed envelope over the ordered WebRTC data channel, and the receiving browser returns its relay receipt. Both peers must be online and directly reachable. Public STUN is optional for discovering network addresses and exposes the client IP to that service.

Programmatic integrations choose their own transport. `HAX.send()` records locally. Transfer its JSON-safe `env` to the remote browser, then call `HAX.submit(env)` there and `HAX.open(env)` as the recipient. An `accepted` receipt records relay acceptance. Opening a message, quoting a price and executing a trade are separate actions.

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
npm run typecheck
npm run build
npm start
```

The production server defaults to port **3000**. Set `PORT` to change it. Use HTTPS outside localhost for browser cryptography. The tests cross-check the bundled WASM against an independent ML-KEM-768 implementation in both directions and exercise altered ciphertext, signed cards, recipient checks, expiry, duplicate delivery and payload validation.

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
