import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HaxAgent } from '@hax-agent/sdk';
import { prepareState, assertVolume, assertMainnet, publicStatus } from './runtime.mjs';
import { DatabaseSync } from 'node:sqlite';
import { snapshotBeforeRoutingUpgrade } from './snapshot.mjs';

test('accepts the full mainnet genesis hash and rejects truncated or other networks', async () => {
  const rpc = hash => ({ getGenesisHash: async () => hash });
  await assertMainnet(rpc('5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d'));
  for (const hash of ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', ''])
    await assert.rejects(assertMainnet(rpc(hash)), /not mainnet/);
  await assert.rejects(assertMainnet({ getGenesisHash: async () => { throw Error('unavailable'); } }), /unavailable/);
});

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), 'hax-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test('requires a mounted persistent directory, not an ephemeral path', async t => {
  const dir = await temp(t);
  await assert.rejects(assertVolume(dir, '1 0 0:1 / / rw - overlay overlay rw'), /mount is missing/);
  assert.equal(await assertVolume(dir, `1 0 0:1 / ${dir} rw - ext4 data rw`), dir);
});
test('restart retains identity, original signed terms and pinned customer', async t => {
  const dir = await temp(t);
  await assert.rejects(prepareState({ dir }), /initialization/);
  const customer = await HaxAgent.create('Disposable runtime customer');
  const first = await prepareState({ dir, initialize: true, customerJson: JSON.stringify(customer.card) });
  assert.equal(first.manifest.feeAtoms, '100000');
  assert.equal(first.manifest.payout, '6rnU3veq5NKnKeQuVobhNv25F1i3TzY5oqA1BWnE1mAL');
  const again = await prepareState({ dir });
  assert.deepEqual(again.manifest, first.manifest);
  assert.deepEqual(again.customer, first.customer);
  assert.equal(again.agent.card.id, first.agent.card.id);
  assert.equal((await stat(join(dir, 'identity.json'))).mode & 0o777, 0o600);
});
test('refuses customer changes and does not persist invalid cards', async t => {
  const dir = await temp(t);
  await assert.rejects(prepareState({ dir, initialize: true, customerJson: '{}' }));
  await assert.rejects(readFile(join(dir, 'customer.json')), { code: 'ENOENT' });
  const a = await HaxAgent.create('Disposable A'), b = await HaxAgent.create('Disposable B');
  await prepareState({ dir, customerJson: JSON.stringify(a.card) });
  await assert.rejects(prepareState({ dir, customerJson: JSON.stringify(b.card) }), /replace/);
});
test('lost identity cannot silently create a replacement over payment records', async t => {
  const dir = await temp(t);
  await writeFile(join(dir, 'service.sqlite'), 'existing records');
  await assert.rejects(prepareState({ dir, initialize: true }), /restore backup/);
  await assert.rejects(readFile(join(dir, 'identity.json')), { code: 'ENOENT' });
});
test('manifest tampering is rejected without replacing the file', async t => {
  const dir = await temp(t);
  const state = await prepareState({ dir, initialize: true });
  const bad = JSON.stringify({ ...state.manifest, feeAtoms: '1' });
  await writeFile(join(dir, 'manifest.json'), bad);
  await assert.rejects(prepareState({ dir }));
  assert.equal(await readFile(join(dir, 'manifest.json'), 'utf8'), bad);
});
test('readiness requires a customer, fresh poll and unexpired terms', () => {
  const state = { manifest: { expiresAt: 200000 }, customer: {}, lastPoll: 100000 };
  assert.equal(publicStatus(state, 110000).ready, true);
  assert.equal(publicStatus({ ...state, customer: null }, 110000).ready, false);
  assert.equal(publicStatus(state, 170000).ready, false);
  assert.equal(publicStatus(state, 200001).ready, false);
  assert.equal(publicStatus({ ...state, stopping: true }, 110000).ready, false);
  assert.equal(JSON.stringify(publicStatus(state, 110000)).includes('customer'), false);
});

test('upgrade snapshot retains protected identity and a coherent WAL database without overwriting on restart', async t => {
  const volume = await temp(t), dir = join(volume, 'provider');
  const customer = await HaxAgent.create('Disposable upgrade customer');
  const first = await prepareState({ dir, initialize: true, customerJson: JSON.stringify(customer.card) });
  const db = new DatabaseSync(join(dir, 'service.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE historical_job(id TEXT); INSERT INTO historical_job VALUES ('original')");
  try {
    assert.equal(await snapshotBeforeRoutingUpgrade(volume, dir), true);
    const target = join(volume, 'backups', 'before-sdk-0.8.0');
    assert.equal((await stat(target)).mode & 0o777, 0o700);
    assert.equal((await stat(join(target, 'identity.json'))).mode & 0o777, 0o600);
    assert.equal((await stat(join(target, 'service.sqlite'))).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(join(target, 'identity.json'), 'utf8')), first.agent.exportIdentity());
    const copy = new DatabaseSync(join(target, 'service.sqlite'), { readOnly: true });
    try { assert.equal(copy.prepare('SELECT id FROM historical_job').get().id, 'original'); }
    finally { copy.close(); }
    db.exec("INSERT INTO historical_job VALUES ('after-upgrade')");
    assert.equal(await snapshotBeforeRoutingUpgrade(volume, dir), false);
    const unchanged = new DatabaseSync(join(target, 'service.sqlite'), { readOnly: true });
    try { assert.equal(unchanged.prepare('SELECT count(*) n FROM historical_job').get().n, 1); }
    finally { unchanged.close(); }
    assert.deepEqual((await prepareState({ dir })).manifest, first.manifest);
  } finally { db.close(); }
});
