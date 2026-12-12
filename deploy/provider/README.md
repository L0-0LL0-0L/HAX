# Persistent HAX report provider

This service runs the reviewed SDK 0.8.0 private-work worker. It charges the approved **0.10 USDC** report fee to the configured public payout wallet. It has no trading wallet or wallet signing endpoint. Customer payment and any later swap require separate wallet approvals.

## Deployment specification

| Setting | Value |
| --- | --- |
| Source | HAX repository, reviewed `private-work-1.0` branch/commit |
| Build context | Repository root |
| Dockerfile | `deploy/provider/Dockerfile` |
| Runtime | Node 24, one continuously running replica |
| Persistent volume | Existing mounted `/data` volume; retain its size and contents |
| Autosleep | Disabled |
| Health check | `/healthz` (process liveness only) |
| Readiness | `/readyz` (503 until configured and polling) |
| Public manifest | `/manifest.json`; signed public fields only |
| Restart | On failure; retain the same volume |
| Provider state | `/data/provider`; never commit, upload publicly or remove |

The service refuses to start without an actual mounted data directory. No keys are generated during image build. Initialize only a fresh volume by setting `HAX_INITIALIZE_PROVIDER=true` for the first successful startup, then remove that variable. If an identity is lost but records remain, startup fails instead of generating another identity. Back up the entire volume privately, including SQLite WAL files; use a stopped-service or provider-supported consistent snapshot.

## Configuration

- `HAX_DATA_DIR=/data`
- `HAX_INITIALIZE_PROVIDER=true` only for first initialization.
- `HAX_CUSTOMER_CARD_JSON`: the selected customer's **public signed card**, copied from HAX Agent ID. This is not a wallet private key or an identity export. One customer is pinned durably; a different card is rejected on restart.
- `HAX_SOLANA_RPC_URL`: dedicated HTTPS Solana mainnet RPC, entered through the host's secure variables interface. Never put it in this repository or chat.
- `HAX_MAILBOX_URL=https://hax-agent.vip/api/mailbox`
- `PORT`: supplied by the host; defaults to 8080.

Missing customer/RPC configuration permits public manifest retrieval but leaves readiness false and does not process work. The host can report the process as healthy while the provider remains unready; check `/readyz` explicitly before asking a customer to pay. Polling readiness does not guarantee delivery or a successful trade. Temporary mailbox failures retry without changing invoices or payment records. No sensitive error bodies, private cards, RPC URLs or trade terms are logged.

On Railway, create a service with the repository root as its source and set `RAILWAY_DOCKERFILE_PATH=deploy/provider/Dockerfile`. Attach the volume before first startup. Configure one replica and the health check above through service settings. Do not use the deprecated `railway.json` format for new services. Review the selected plan, projected resource cost and spending controls before deployment; no hosting budget has been approved by this runbook.

## Manifest approval and renewal

Read `/manifest.json`, verify the provider identity and payout through a trusted channel, then import it in HAX → Meteora → Private work. The customer must explicitly approve the complete signed manifest. Restarting does not renew or replace it. The initial manifest lasts seven days. Expired terms make readiness false and reject new work, while the worker can reconcile historical jobs. Renewal is an explicit operator action with the existing identity and `hax-service publish`; customers must approve the new hash. Do not change customer/identity or discard records to resolve a pending payment.

## Funded acceptance test

1. Publish the tested web UI; verify `/readyz` and the approved manifest's exact 0.10 USDC fee/payout.
2. With the pinned customer, request a small supported SOL→USDC analysis; this is a proposed trade, not a swap.
3. Confirm encrypted invoice delivery and exact request/invoice/manifest bindings.
4. Prepare payment. Review the 0.10 USDC recipient, separate SOL network fee and any token-account creation cost. The human approves the wallet transaction.
5. Reconcile the original signature to finalized status, then verify the encrypted report's bank snapshot/slot, output, fees and customer limits.
6. Restart the provider and poll the same job. Verify the same saved invoice/payment/result, with no second charge or analysis run.
7. Any `refund_due` is a manual operator obligation; no escrow or automatic refund is provided.

The application code and local fixture tests do not establish that funded delivery has passed. Record the actual signature and outcome only after the wallet-approved test succeeds.

## Local checks

Run `npm ci --ignore-scripts && npm test` in this directory. Tests use disposable unfunded identities and temporary state. Build the image from the repository root with `docker build -f deploy/provider/Dockerfile .` when Docker is available. These checks do not deploy, transfer USDC or execute trades.

## SDK 0.8.0 upgrade snapshot

Before starting the upgraded worker, the runtime makes a one-time protected copy at `/data/backups/before-sdk-0.8.0`. It copies the existing identity, signed manifest and customer card, and uses SQLite's backup API for a coherent database copy, including committed WAL data. Files have mode 0600; the snapshot directory has mode 0700. A completed snapshot is never overwritten on restart. Failure stops startup before the worker opens the database.

This is a local rollback checkpoint on the **same volume**, not an offsite or disaster-recovery backup. It does not rotate keys, renew terms, change the customer or reset invoices. Retain independent private backups through your hosting procedures.

For rollback, first stop the worker. Preserve a fresh coherent copy of current state and reconcile any jobs/payments created since the upgrade before restoring anything. Reverting the image alone is preferable if its old schema remains compatible. Never restore a stale database over newer payment records or delete identity files to force startup. A restore needs the original matching identity, manifest, customer and database together, with no other process using the database.
