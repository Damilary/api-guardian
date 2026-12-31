import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const here = fileURLToPath(import.meta.url);
const registry = fileURLToPath(new URL('../examples/offline', import.meta.url));
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const pin = '20d83f18633db23bdc39910a2cde4cfdbd5a82b23446e7a6719ce8e11d5dd9b9';
const cliError = 'GUARDIAN_FAILED: check input, explicit directories, policy and state';
const raw = 'SYNTHETIC-INSPECTOR-OUTPUT';
const run = promisify(childProcess.execFile);
const win = { skip: process.platform !== 'win32' };

if (process.argv[2] === '--stub') {
  process.stdout.write(raw);
  process.stderr.write(raw);
  if (process.argv[3] === 'nonzero') process.exitCode = 17;
  else setTimeout(() => { process.exitCode = 18; }, 30000);
} else if (process.argv[2] === '--probe') {
  const [, , , mode, surface, state] = process.argv;
  const system = process.env.SystemRoot;
  const home = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0');
  // Mutate the isolated process only after Node startup; never invoke an untrusted executable.
  if (mode === 'malformed') process.env.SystemRoot = `${system}\\..\\Windows`;
  let calls = 0;
  let fault;
  function intercepted() { throw new Error('expected promisified execFile'); }
  intercepted[promisify.custom] = async (file, args, options) => {
    calls++;
    if (mode === 'malformed') throw new Error('malformed root reached spawn');
    if (mode === 'real') {
      // Assert after the registry call as well: a wrapper error must not count as a valid refusal.
      assert.equal(file, path.join(home, 'powershell.exe'));
      assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
      assert.equal(args.length, 5);
      assert.equal(options.cwd, home);
      assert.equal(options.timeout, 10000);
      assert.equal(options.windowsHide, true);
      assert.equal(options.shell, false);
      assert.deepEqual(Object.keys(options.env).sort(), ['GUARDIAN_REGISTRY_PATHS', 'PSModulePath', 'Path', 'SystemRoot'].sort());
      assert.equal(options.env.SystemRoot, system);
      assert.equal(options.env.Path, path.join(system, 'System32'));
      assert.equal(options.env.PSModulePath, path.join(home, 'Modules'));
      return run(file, args, options);
    }
    try {
      if (mode === 'missing') return await run(path.join(path.dirname(state), 'synthetic-absent.exe'), [], options);
      // Test-only executable redirection; use the real Node execFile timer and child exit.
      return await run(process.execPath, [here, '--stub', mode], options);
    } catch (error) {
      fault = { code: error.code, killed: error.killed, signal: error.signal, stdout: error.stdout, stderr: error.stderr };
      throw error;
    }
  };
  childProcess.execFile = intercepted;
  syncBuiltinESMExports();
  if (surface !== 'esm') {
    process.argv = [process.execPath, cli, surface, registry, state, path.join(registry, 'request.json'), `--registry-sha256=${pin}`];
    await import('../dist/cli.js');
  } else {
    const { createGuardian, GuardianRegistryError } = await import('../dist/index.js');
    const start = () => createGuardian({ registryRoot: registry, stateDir: state, registryPackSha256: pin });
    if (mode === 'real') await start();
    else await assert.rejects(start, (error) => {
      assert.ok(error instanceof GuardianRegistryError);
      assert.deepEqual(error.issues, ['registry paths must identify readable local files and directories without traversal or links']);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack, /SYNTHETIC-INSPECTOR-OUTPUT|synthetic-absent\.exe|ENOENT|SIGTERM/u);
      return true;
    });
  }
  assert.equal(calls, mode === 'real' ? 2 : mode === 'malformed' ? 0 : 1);
  if (mode === 'missing') assert.equal(fault?.code, 'ENOENT');
  if (mode === 'nonzero') assert.deepEqual(fault, { code: 17, killed: false, signal: null, stdout: raw, stderr: raw });
  if (mode === 'timeout') {
    assert.equal(fault?.killed, true);
    assert.equal(fault?.signal, 'SIGTERM');
    assert.equal(fault?.stdout, raw);
    assert.equal(fault?.stderr, raw);
  }
} else {
  for (const mode of ['real', 'malformed', 'missing', 'nonzero', 'timeout']) {
    test(`Windows inspector: ${mode}`, win, async (t) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'guardian-inspector-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      await Promise.all((mode === 'real' ? ['esm'] : ['esm', 'preflight', 'record-result']).map(async (surface) => {
        const state = path.join(dir, surface);
        const env = { SystemRoot: process.env.SystemRoot, PATH: dir, PSModulePath: dir, GUARDIAN_REGISTRY_PATHS: 'synthetic-parent-data' };
        const result = await run(process.execPath, [here, '--probe', mode, surface, state], { cwd: dir, env, timeout: 21000 })
          .then((r) => ({ ...r, code: 0 }), (error) => ({ stdout: error.stdout, stderr: error.stderr, code: error.code }));
        assert.equal(result.code, surface === 'esm' ? 0 : 1, result.stderr);
        assert.equal(result.stdout, '');
        assert.equal(result.stderr, surface === 'esm' ? '' : `${cliError}\n`);
        await assert.rejects(stat(state), { code: 'ENOENT' });
      }));
    });
  }
}
