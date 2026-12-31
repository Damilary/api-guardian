import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GUARDIAN_FAILURE_LEDGER_FILE, GUARDIAN_LEDGER_FILE, appendGuardianFailureAudit,
  createGuardian, readGuardianLedger, withLedgerTransaction,
} from '../dist/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const registry = path.join(root, 'examples', 'offline');
const audit = { occurredAt: '2026-01-15T00:00:00.000Z', code: 'FIXTURE', requestId: null, detail: 'synthetic' };

async function snapshot(dir) {
  const names = (await fs.readdir(dir)).sort();
  return Promise.all(names.map(async (name) => [name, await fs.readFile(path.join(dir, name))]));
}

const recovering = process.argv[2] === '--recovery';
for (const file of recovering ? [] : [GUARDIAN_LEDGER_FILE, GUARDIAN_FAILURE_LEDGER_FILE]) {
  for (const [method, errno] of [['writeFile', 'EPERM'], ['sync', 'ERR_ACCESS_DENIED']]) {
    for (const seeded of [false, true]) {
      test(`${file}: ${method} initialization fault with ${seeded ? 'populated' : 'fresh'} state`, async (t) => {
        const dir = await fs.mkdtemp(path.join(tmpdir(), 'guardian-lock-fault-'));
        t.after(() => fs.rm(dir, { recursive: true, force: true }));
        const fixture = JSON.parse(await fs.readFile(path.join(registry, 'request.json'), 'utf8'));
        if (seeded) {
          const guardian = await createGuardian({ registryRoot: registry, stateDir: dir });
          await guardian.preflight(fixture);
          await appendGuardianFailureAudit(dir, audit);
          assert.equal((await readGuardianLedger(dir)).length, 1);
        }
        const before = await snapshot(dir);
        const lock = path.join(dir, `${file}.lock`);
        const originalOpen = fs.open;
        let injected = 0;
        let closed = 0;
        let failure;
        fs.open = async (name, flags, ...rest) => {
          const handle = await originalOpen(name, flags, ...rest);
          if (name === lock && flags === 'wx') {
            const close = handle.close.bind(handle);
            handle.close = async () => { await close(); closed++; };
            handle[method] = async () => {
              injected++;
              // Model a partially written lock header before a failed write.
              if (method === 'writeFile') await handle.write('partial');
              throw Object.assign(new Error('synthetic diagnostic must not escape'), { code: errno });
            };
          }
          return handle;
        };
        syncBuiltinESMExports();
        try {
          if (file === GUARDIAN_LEDGER_FILE) {
            await withLedgerTransaction(dir, 0, async () => assert.fail('locked callback ran'));
          } else {
            await appendGuardianFailureAudit(dir, audit);
          }
        } catch (error) {
          failure = error;
        } finally {
          fs.open = originalOpen;
          syncBuiltinESMExports();
        }
        assert.equal(injected, 1);
        assert.deepEqual(await snapshot(dir), before, 'state bytes or file set changed');
        assert.equal(closed, 1, 'owned handle was not closed');
        assert.equal(failure?.message, 'GUARDIAN_LEDGER_LOCK_INIT_FAILED');
        assert.equal(failure?.code, 'GUARDIAN_LEDGER_LOCK_INIT_FAILED');
        assert.equal(failure?.cause, undefined);

        // Fresh uninstrumented Node process; no stale lock removal by the test.
        const recovery = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--recovery', dir, file, String(seeded)],
          { encoding: 'utf8', timeout: 30000 });
        assert.ifError(recovery.error);
        assert.equal(recovery.status, 0, recovery.stderr);
        assert.deepEqual((await fs.readdir(dir)).sort(), seeded
          ? [GUARDIAN_FAILURE_LEDGER_FILE, GUARDIAN_LEDGER_FILE].sort() : [file]);
      });
    }
  }
}

if (!recovering) {
  test('contending writer does not remove an existing lock', async (t) => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'guardian-lock-owned-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const lock = path.join(dir, `${GUARDIAN_LEDGER_FILE}.lock`);
    await fs.writeFile(lock, 'other writer');
    const before = await snapshot(dir);
    await assert.rejects(withLedgerTransaction(dir, 0, async () => assert.fail('locked callback ran')),
      { message: 'GUARDIAN_LEDGER_LOCK_TIMEOUT' });
    assert.deepEqual(await snapshot(dir), before);
  });

  test('unavailable lock removal fails closed with a distinct sanitized error', async (t) => {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'guardian-lock-cleanup-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const lock = path.join(dir, `${GUARDIAN_LEDGER_FILE}.lock`);
    const { open, rm } = fs;
    let closeCompleted = false;
    let triedRemoval = false;
    fs.open = async (name, flags, ...rest) => {
      const handle = await open(name, flags, ...rest);
      if (name === lock && flags === 'wx') {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); closeCompleted = true; };
        handle.sync = async () => { throw new Error('synthetic sync fault'); };
      }
      return handle;
    };
    fs.rm = async (name, ...rest) => {
      if (name !== lock) return rm(name, ...rest);
      triedRemoval = closeCompleted;
      throw new Error('synthetic removal fault');
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(withLedgerTransaction(dir, 0, async () => assert.fail('locked callback ran')),
        (error) => error.message === 'GUARDIAN_LEDGER_LOCK_CLEANUP_FAILED' && error.code === error.message && !error.cause);
    } finally {
      Object.assign(fs, { open, rm });
      syncBuiltinESMExports();
    }
    assert.equal(triedRemoval, true);
    assert.deepEqual(await fs.readdir(dir), [path.basename(lock)]);
  });
}

if (recovering) {
  const [, , , dir, file, seeded] = process.argv;
  if (file === GUARDIAN_FAILURE_LEDGER_FILE) {
    await appendGuardianFailureAudit(dir, audit);
    const lines = (await fs.readFile(path.join(dir, file), 'utf8')).trimEnd().split('\n').map(JSON.parse);
    assert.equal(lines.length, seeded === 'true' ? 2 : 1);
    assert.equal(lines.at(-1).detail, 'synthetic');
  } else {
    const fixture = JSON.parse(await fs.readFile(path.join(registry, 'request.json'), 'utf8'));
    const guardian = await createGuardian({ registryRoot: registry, stateDir: dir });
    const result = await guardian.preflight({ ...fixture, requestId: 'gdn-recovered', lineageId: 'gln-recovered' });
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.externalAccessPermitted, false);
    assert.equal((await readGuardianLedger(dir)).length, seeded === 'true' ? 2 : 1);
  }
}
