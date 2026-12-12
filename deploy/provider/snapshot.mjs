import { mkdir, mkdtemp, readFile, writeFile, lstat, rename, chmod, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

/** One protected, coherent pre-upgrade copy on the existing volume; never exports keys. */
export async function snapshotBeforeRoutingUpgrade(volume, stateDir) {
  const root = join(volume, 'backups');
  const target = join(root, 'before-sdk-0.8.0');
  try {
    const marker = JSON.parse(await readFile(join(target, 'complete.json'), 'utf8'));
    if (marker.version !== 1) throw Error('Invalid upgrade snapshot marker.');
    return false;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(root, '.routing-'));
  try {
    for (const name of ['identity.json', 'manifest.json', 'customer.json']) {
      const source = join(stateDir, name);
      try {
        if (!(await lstat(source)).isFile()) throw Error('Protected state must be a regular file.');
        await writeFile(join(staging, name), await readFile(source), { mode: 0o600, flag: 'wx' });
      } catch (e) {
        if (e.code === 'ENOENT' && name === 'customer.json') continue;
        throw e;
      }
    }
    const dbPath = join(stateDir, 'service.sqlite');
    let present = false;
    try {
      if (!(await lstat(dbPath)).isFile()) throw Error('Provider database must be a regular file.');
      present = true;
    }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (present) {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try { await backup(db, join(staging, 'service.sqlite')); }
      finally { db.close(); }
      await chmod(join(staging, 'service.sqlite'), 0o600);
    }
    await writeFile(join(staging, 'complete.json'), JSON.stringify({ version: 1, createdAt: Date.now(), database: present }), { mode: 0o600, flag: 'wx' });
    await rename(staging, target);
    return true;
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}
