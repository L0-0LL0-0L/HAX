# HAX Update 1.0 pilot runbook

## Scope

One customer, one explicitly approved operator provider, and one service: an indicative SOL→USDC Meteora DLMM pre-trade report. Maximum proposed size is 1 SOL, maximum slippage is 100 bps. The report evaluates customer-supplied minimum output, impact and pool-fee limits. Passing those limits is not a profitability claim or permission to trade.

The service uses the existing encrypted HAX mailbox and libcrux ML-KEM-768 key establishment. The provider can read the request. The relay sees message metadata. The payment server receives the signed manifest/invoice and public transaction details, including hashes, but not plaintext trade terms. Public Solana transfers expose payer, payout, fee and an opaque invoice reference. Classical Ed25519 still authenticates identities; this is not a fully post-quantum system or a proof of the whole application.

## Operator setup

Follow the exact package installation and `hax-service` commands in [SDK setup](../sdk/README.md#sdk-070--hax-update-10--single-customer-private-work). Retain a protected private directory and database, configure your dedicated mainnet RPC in the operator environment, and run the worker continuously. No hosted provider is created automatically.

The approved pilot terms in `sdk/pilot.config.json` are **0.10 USDC per report** (`100000` integer atoms, 6 decimals), canonical Solana mainnet USDC, paid to `6rnU3veq5NKnKeQuVobhNv25F1i3TzY5oqA1BWnE1mAL`. Network fees and any required token-account rent are estimated separately before wallet approval. `npx hax-service publish ./provider` signs these terms with the operator's protected identity; other providers may explicitly supply their own payout and fee arguments.

Before any paid pilot, initialize or restore a dedicated provider identity, pin the customer's public signed card, and share only the public manifest. Verify the identity and payout through a trusted channel. The customer must approve the complete signed manifest hash. Renewing the manifest or changing the price requires new customer approval; historical jobs retain their original terms. A bundled preset does not create an online provider or grant approval.

The browser flow and the SDK each retain their own job state. MCP can request and poll work but has no wallet tools. SDK-created jobs require an integrator-controlled payment UI and `recordPayment` after the separately approved transfer; they are not automatically imported into the browser's local jobs. Keep service provider identities distinct from quote/paper workers when sharing an MCP requester inbox.

## Delivery and payment states

| Event | Persisted behavior |
| --- | --- |
| New request | Save immutable request and envelope before delivery. No payment or trade occurs. |
| Provider accepts | Return a signed invoice with exact fee, payout, payer, request and expiry bindings. |
| Wallet approves | Save signed transaction bytes and signature before sending. |
| Delivery uncertain | Reconcile the original signature; retry only identical bytes. |
| Failed or expired chain transaction | Unlock only after definitive status/blockhash reconciliation. A failed transaction can still incur network fees. |
| Finalized exact timely transfer | Claim signature once and run bounded read-only analysis. |
| Timely transfer reported late | Use chain block time; recover the original job without charging again. |
| Finalized exact late transfer | Persist `refund_due` / `payment_expired`; do not run analysis. |
| Invalid or nonfinalized evidence | Keep the saved proof for verification/retry; no paid work. |
| Analysis fails after payment | Persist `refund_due` / `analysis_failed`. Manual operator resolution is required. |
| Valid report fails customer limits | Deliver the report with `limitsPassed: false`; do not trade. |
| Duplicate or expired message delivery | Reuse the saved result, or renew only its encrypted transport; do not change the invoice or rerun completed work. |

Never clear browser/private worker storage or switch devices while payment is unresolved. Browser Web Locks coordinate tabs in one profile, not separate devices. SQLite jobs and execution leases coordinate worker processes sharing the same database. Keep backups private. The pilot has no escrow, automatic refund engine, payment channels, reputation marketplace or autonomous funded execution.

## Validation and release checks

Automated checks use disposable unfunded keys, real libcrux encryption, authenticated messages, local SQLite restarts and simulated RPC/payment evidence. They cover invoice/manifest tampering, exact transfer validation, late-payment recovery, provider failures, replay protection, mailbox separation, wallet refusal, saved bytes and duplicate approval prevention.

Run `npm ci`, `npm run typecheck`, `npm test`, `npm run test:sdk`, `npm run build`, and `npm run pack:sdk`. Install the resulting archive in a clean temporary project with the documented peers and check imports and CLI initialization.

Before production use, complete deployment-specific checks against the configured hosted mailbox and dedicated RPC, validate the UI in the target browsers, and configure the actual operator. Funded delivery has not been validated by these fixture tests. A funded pilot requires separately authorized customer wallet approval, followed by checking the finalized transfer and encrypted report or recovery receipt. Never describe a fixture as a live payment.

## SDK 0.8.0 provider selection and operator upgrade

1. Import each operator's public signed manifest in **Meteora → Private work**. Check its full fingerprint, fee, payout, scope and expiry. Import is not approval.
2. Approve the exact manifest and explicitly select the provider for a new job. Renewals or changed terms require another approval.
3. Send an unpaid health probe and collect its signed response. A mailbox queue receipt alone does not establish responsiveness. The operator only answers its pinned customer.
4. Compare compatible, approved, unexpired providers with a response received within two minutes. Lowest fee compares integer USDC atoms; fastest uses measured round-trip response time; reliability uses this customer's verified completed-job observations and sample counts. No history means no invented reliability score.
5. Request the report from the selected provider, review its invoice, and separately approve any payment in your wallet. Changing preference never sends a new request or payment.
6. Recover existing work using its original provider and exact signed manifest. Revoke approval to prevent new work without deleting recovery records. Keep old manifests when changing SDK/MCP configuration.

The SDK adds `ServiceProviders`, the `hax-services` CLI, and MCP list/select/probe/collect/rank/retry tools. No wallet or swap signing is exposed to MCP. See [SDK commands](../sdk/README.md#sdk-080--explicitly-selected-private-work-providers).

Upgrade the operator using the reviewed SDK archive with its existing `/data` volume, identity, customer pin and signed manifest. Keep `HAX_INITIALIZE_PROVIDER=false`. The runtime creates a protected same-volume checkpoint before opening the upgraded worker; see [snapshot and rollback limits](../deploy/provider/README.md#sdk-080-upgrade-snapshot). Verify process health, readiness and unchanged public manifest after deployment, then test an authenticated probe from the actual pinned customer. `/readyz` alone does not prove encrypted probe delivery.

The two-provider integration check is `HAX_TEST_MAILBOX=https://hax-agent.vip/api/mailbox node sdk/test/live-services.mjs`. It exercises real encrypted hosted delivery, correlated health, selected-provider invoices, byte-identical retries and SQLite restarts using disposable unfunded identities. It sends no payment and runs no report analysis. The production pilot remains one operator and one pinned customer until real demand supports adding providers.
