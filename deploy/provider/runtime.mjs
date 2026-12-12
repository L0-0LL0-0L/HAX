import { mkdir, readFile, readdir, open, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { HaxAgent } from '@hax-agent/sdk';
import { publishService, verifyProvider } from '@hax-agent/sdk/service';

// The deployment pins the reviewed 0.8.0 archive, including these validation modules.
const sdkRoot = new URL('../', import.meta.resolve('@hax-agent/sdk'));
const { verifyCard } = await import(new URL('src/lib/hax-crypto.js', sdkRoot));
const pilot = JSON.parse(await readFile(new URL('../pilot.config.json', sdkRoot), 'utf8'));

// getGenesisHash returns the full hash, not the shortened CAIP-2 chain identifier.
export const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
export async function assertMainnet(connection) {
  if (await connection.getGenesisHash() !== MAINNET_GENESIS)
    throw Error('RPC is not mainnet.');
}

export async function assertVolume(dir, mountInfo) {
  const path = resolve(dir);
  if (path === '/') throw Error('A dedicated persistent mount is required.');
  const text = mountInfo ?? await readFile('/proc/self/mountinfo', 'utf8');
  const mounts = text.split('\n').map(line => line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8))));
  if (!mounts.includes(path)) throw Error('Persistent data mount is missing.');
  if (!(await lstat(path)).isDirectory()) throw Error('Data mount must be a directory.');
  return path;
}

async function load(path) {
  try {
    if (!(await lstat(path)).isFile()) throw Error('State must be a regular file.');
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function saveNew(path, value) {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
  finally { await file.close(); }
}

export async function prepareState({ dir, initialize = false, customerJson, endpoint }) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const identityPath = join(dir, 'identity.json');
  let identity = await load(identityPath);
  if (!identity) {
    if (!initialize) throw Error('Explicit first-time initialization is required.');
    if ((await readdir(dir)).length) throw Error('Existing state without identity: restore backup.');
    const fresh = await HaxAgent.create('HAX report provider', { endpoint });
    identity = fresh.exportIdentity();
    await saveNew(identityPath, identity);
  }
  const agent = await HaxAgent.restore(identity, { endpoint });
  const manifestPath = join(dir, 'manifest.json');
  let manifest = await load(manifestPath);
  if (!manifest) {
    if ((await readdir(dir)).some(name => name.startsWith('service.sqlite')))
      throw Error('Database exists without manifest: restore backup.');
    manifest = publishService(agent, pilot.payout, pilot.feeAtoms);
    await saveNew(manifestPath, manifest);
  }
  verifyProvider(manifest, Math.min(Date.now(), manifest.expiresAt - 1));
  if (manifest.card.id !== agent.card.id || manifest.card.sig !== agent.card.sig ||
      manifest.feeAtoms !== pilot.feeAtoms || manifest.payout !== pilot.payout ||
      manifest.network !== pilot.network || manifest.mint !== pilot.mint ||
      manifest.decimals !== pilot.decimals)
    throw Error('Stored provider or pilot terms differ; operator review required.');
  const customerPath = join(dir, 'customer.json');
  const saved = await load(customerPath);
  const supplied = customerJson ? verifyCard(JSON.parse(customerJson)) : null;
  if (saved) verifyCard(saved);
  if (saved && supplied && JSON.stringify(saved) !== JSON.stringify(supplied))
    throw Error('Refusing to replace the pinned customer.');
  const customer = saved ?? supplied;
  if (customer?.id === agent.card.id) throw Error('Customer must be a separate identity.');
  if (!saved && customer) await saveNew(customerPath, customer);
  return { agent, manifest, customer };
}

export function publicStatus({ manifest, customer, lastPoll = 0, stopping = false }, now = Date.now()) {
  const ready = !!customer && !stopping && manifest.expiresAt > now && lastPoll > now - 60_000;
  return { ready, acceptingNewWork: ready, manifestExpiresAt: manifest.expiresAt };
}
