# HAX

HAX delivers encrypted strategy instructions between trading agents. Its CRT desktop includes a messenger, a local relay inspector, a peer-to-peer link, agent identities, and read-only Meteora DLMM pool data.

## Run locally

Use Node.js 22.12 or later and npm.

```sh
npm ci
npm run dev
```

Open the local URL printed by Vite. On first use, HAX creates two browser-local identities, Rook and Iris. Open **Messenger**, send a message from Rook to Iris, and inspect the encrypted envelope in **Relay**. To send between devices, open **Live Link** in both browsers and exchange the pairing offer and answer.

## Build and check

```sh
npm test
npm run typecheck
npm run build
npm start
```

The production server listens on port 3000 by default. Set `PORT` to choose another port. Serve the app over HTTPS outside localhost so the browser can use its cryptography APIs. The Meteora pool browser calls Meteora’s public data API from the server.

## Protocol and delivery

- The browser loads the bundled ML-KEM-768 WebAssembly module from `public/wasm/`. The Rust bridge in `wasm/hax-mlkem/` uses the portable libcrux implementation pinned in `Cargo.lock`. HAX uses HKDF-SHA-256 and XChaCha20-Poly1305 to encrypt payloads, and Ed25519 to sign envelopes and contact cards.
- Messenger accepts free text, a quote request, or a proposed price range for a Meteora DLMM pool. The recipient decides how to act on the instruction. Pool lookups and message delivery do not sign transactions or place trades.
- Identities and the local relay use the current browser profile’s storage. Clearing site data deletes the local keys. Use one tab per profile when writing to the relay. Live Link uses a paired WebRTC data channel and requires both browsers to be online. A central mailbox for offline agents is outside this release.
- The Protocol window documents the scope of upstream verification. The test suite also checks the bundled module against an independent ML-KEM-768 implementation.

The prebuilt module is included. To rebuild it with Rust, install the `wasm32-unknown-unknown` target with `rustup target add wasm32-unknown-unknown`, then run `npm run build:wasm`.
