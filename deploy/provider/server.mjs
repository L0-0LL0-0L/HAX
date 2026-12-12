import { createServer } from 'node:http';
import { join } from 'node:path';
import { Connection } from '@solana/web3.js';
import { ServiceWorker, finalizedPayment } from '@hax-agent/sdk/service-worker';
import { meteoraPricer } from '@hax-agent/sdk/meteora';
import { assertVolume, assertMainnet, prepareState, publicStatus } from './runtime.mjs';
import { snapshotBeforeRoutingUpgrade } from './snapshot.mjs';

process.umask(0o077);
async function main() {
  const volume = await assertVolume(process.env.HAX_DATA_DIR ?? '/data');
  const dir = join(volume, 'provider');
  const state = await prepareState({
    dir,
    initialize: process.env.HAX_INITIALIZE_PROVIDER === 'true',
    customerJson: process.env.HAX_CUSTOMER_CARD_JSON,
    endpoint: process.env.HAX_MAILBOX_URL,
  });
  const rpc = process.env.HAX_SOLANA_RPC_URL;
  await snapshotBeforeRoutingUpgrade(volume, dir);
  let worker;
  if (rpc && state.customer) {
    if (new URL(rpc).protocol !== 'https:') throw Error('HTTPS mainnet RPC required.');
    const connection = new Connection(rpc, { commitment: 'confirmed', disableRetryOnRateLimit: true });
    await assertMainnet(connection);
    worker = new ServiceWorker(state.agent, state.manifest, state.customer,
      meteoraPricer(rpc), signature => finalizedPayment(rpc, signature), join(dir, 'service.sqlite'));
  }
  state.lastPoll = 0;
  state.stopping = false;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method !== 'GET') { res.writeHead(405); res.end('{}'); return; }
    if (req.url === '/manifest.json') { res.end(JSON.stringify(state.manifest)); return; }
    if (req.url === '/healthz') { res.end(JSON.stringify({ alive: !state.stopping })); return; }
    if (req.url === '/readyz') {
      const status = publicStatus(state);
      res.writeHead(status.ready ? 200 : 503); res.end(JSON.stringify(status)); return;
    }
    res.writeHead(404); res.end('{}');
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  const port = Number(process.env.PORT ?? 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid port.');
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(port, '0.0.0.0', ok); });
  console.log(JSON.stringify({ event: 'provider_started', configured: !!worker, provider: state.agent.card.id }));
  let wake;
  const stop = () => {
    state.stopping = true;
    wake?.();
    server.close();
    setTimeout(() => process.exit(0), 25_000).unref();
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  let wasUnavailable = false;
  while (!state.stopping) {
    if (worker) {
      try {
        await worker.runOnce();
        state.lastPoll = Date.now();
        if (wasUnavailable) console.log('{"event":"provider_poll_recovered"}');
        wasUnavailable = false;
      } catch {
        state.lastPoll = 0;
        if (!wasUnavailable) console.error('{"event":"provider_poll_unavailable"}');
        wasUnavailable = true;
      }
    }
    if (!state.stopping) await new Promise(resolve => {
      const timer = setTimeout(resolve, 5000);
      wake = () => { clearTimeout(timer); resolve(); };
    });
  }
  worker?.db.close();
}
main().catch(() => {
  console.error('{"event":"provider_start_failed","action":"Check persistent volume, protected state, customer card and mainnet RPC."}');
  process.exitCode = 1;
});
