import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = path.join(root, 'dist', 'cli.js');
const registryRoot = path.join(root, 'examples', 'offline');
const api = () => import('../dist/index.js');

export const request = {
  schemaVersion: '2.1.0', requestId: 'gdn-example-request', lineageId: 'gln-example-lineage', attempt: 1,
  timestamp: '2026-01-15T00:00:00.000Z', actor: 'example-user', runtime: 'example-app',
  provider: 'example-provider', accountRef: 'example-account', projectRef: 'example-project',
  resourceScope: 'project', service: 'example-service', operation: 'items.read', environment: 'offline',
  costLane: 'example-lane', customerOrInternalOwner: 'example-owner', estimatedUnits: 1,
  unitType: 'request', mutationClass: 'read', approvalRef: null, dryRun: true, externalNetwork: false,
};

export async function workspace(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'api-guardian-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('factory requires explicit registry and state directories', async () => {
  const { createGuardian } = await api();
  await assert.rejects(createGuardian(), /explicit.*registryRoot.*stateDir/i);
  await assert.rejects(createGuardian({ registryRoot: '.', stateDir: '.' }), /absolute/i);
});

test('offline policy returns a non-authorizing decision and audits it', async (t) => {
  const stateDir = await workspace(t);
  const { createGuardian, readGuardianLedger } = await api();
  const guardian = await createGuardian({ registryRoot, stateDir });
  const result = await guardian.preflight(request);
  assert.equal(result.decision, 'ALLOW');
  assert.equal(result.externalAccessPermitted, false);
  assert.equal((await readGuardianLedger(stateDir)).length, 1);
});

test('offline example cannot authorize an external request', async (t) => {
  const stateDir = await workspace(t);
  const { createGuardian } = await api();
  const guardian = await createGuardian({ registryRoot, stateDir });
  const result = await guardian.preflight({ ...request, dryRun: false, externalNetwork: true });
  assert.equal(result.decision, 'HARD_STOP');
  assert.equal(result.externalAccessPermitted, false);
  assert.ok(result.reasonCodes.includes('ACCOUNT_AUTHORITY_UNVERIFIED'));
});

test('CLI runs out of tree and reports a non-authorizing offline decision', async (t) => {
  const dir = await workspace(t);
  const input = path.join(dir, 'request.json');
  await writeFile(input, JSON.stringify(request));
  const result = spawnSync(process.execPath, [cli, 'preflight', registryRoot, path.join(dir, 'state'), input], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).externalAccessPermitted, false);
});

test('CLI sends no rejected input or registry paths to stderr', async (t) => {
  const dir = await workspace(t);
  const input = path.join(dir, 'request.json');
  await writeFile(input, 'sensitive-not-json');
  const result = spawnSync(process.execPath, [cli, 'preflight', registryRoot, path.join(dir, 'state'), input], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /INPUT_INVALID/);
  assert.doesNotMatch(result.stderr, /sensitive-not-json/);
});

async function configured(t) {
  const dir = await workspace(t);
  const registry = path.join(dir, 'registry');
  const stateDir = path.join(dir, 'state');
  await cp(registryRoot, registry, { recursive: true });
  async function edit(file, mutate) {
    const target = path.join(registry, `${file}.v1.json`);
    const data = JSON.parse(await readFile(target, 'utf8'));
    mutate(data);
    await writeFile(target, JSON.stringify(data));
  }
  const { createGuardian } = await api();
  const open = (now = request.timestamp) => createGuardian({ registryRoot: registry, stateDir, now: () => new Date(now) });
  return { edit, open, stateDir };
}

async function enableSyntheticProject(edit) {
  await edit('policies', (doc) => { doc.externallyPermittedDecisions = ['ALLOW', 'WARN']; });
  await edit('boundaries', ({ boundaries: [boundary] }) => { boundary.accountVerification = 'verified'; });
  await edit('account-identities', ({ accounts }) => accounts.push({
    providerId: request.provider, accountRef: request.accountRef, authorityOwnerRef: 'example-admin',
    authorityStatus: 'owner-confirmed', credentialReference: 'example-credential-ref',
    localAuthenticationStatus: 'authenticated-active', permittedResourceScopes: ['project'],
  }));
}

const external = { ...request, externalNetwork: true, dryRun: false };

function call(label, overrides = {}) {
  return { ...external, requestId: `gdn-example-${label}`, lineageId: `gln-example-${label}`, ...overrides };
}

async function meter(edit, amount = 6, limit = 10) {
  await edit('services.example', ({ services: [service] }) => {
    Object.assign(service, { pricingMode: 'metered', minorUnitsPerBillingUnit: amount });
  });
  await edit('boundaries', ({ boundaries: [boundary] }) => {
    Object.assign(boundary, { monthlyFinancialLimitMinor: limit, currency: 'USD' });
  });
}

function outcome(preflight, overrides = {}) {
  return {
    schemaVersion: request.schemaVersion, requestId: preflight.requestId, occurredAt: request.timestamp,
    status: 'succeeded', actualUnits: 1, actualCostMinor: 0, currency: 'USD', providerUsageRef: null,
    errorCode: null, ...overrides,
  };
}

test('both historical writers are rejected before replay or retry without changing any files', async (t) => {
  const { edit, open, stateDir } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  await mkdir(stateDir);
  const ledger = path.join(stateDir, 'usage-ledger.jsonl');
  const { readGuardianLedger } = await api();
  const incompatible = { name: 'GuardianLedgerError', code: 'GUARDIAN_LEDGER_INCOMPATIBLE_VERSION', message: 'GUARDIAN_LEDGER_INCOMPATIBLE_VERSION' };
  for (const writer of ['baseline', 'rc1']) {
    for (const month of ['same', 'rollover']) {
      await t.test(`${writer} ${month} settlement`, async () => {
        const full = await readFile(new URL(`fixtures/${writer}-${month}.jsonl`, import.meta.url), 'utf8');
        const [preflight, execution, reconciliation] = full.trimEnd().split('\n');
        const prior = JSON.parse(preflight).payload.request;
        const result = JSON.parse(execution).payload.result;
        const now = month === 'same' ? result.occurredAt : '2026-02-01T00:00:01.000Z';
        assert.equal(JSON.parse(reconciliation).occurredAt, writer === 'baseline' ? result.occurredAt : now);
        for (const raw of [full, `${preflight}\n${execution}\n`, `${preflight}\n${execution}`]) {
          await writeFile(ledger, raw);
          const guardian = await open(now);
          await assert.rejects(guardian.preflight(prior), incompatible);
          await assert.rejects(guardian.preflight(call('after-legacy')), incompatible);
          await assert.rejects(guardian.recordExecutionResult(result), incompatible);
          await assert.rejects(guardian.recordExecutionResult({}), incompatible);
          await assert.rejects(readGuardianLedger(stateDir), incompatible);
          assert.deepEqual(await readFile(ledger), Buffer.from(raw));
          assert.deepEqual(await readdir(stateDir), ['usage-ledger.jsonl']);
        }
      });
    }
  }
});

test('mixed, unknown or missing ledger versions block exact diagnostic replay and CLI output', async (t) => {
  const stateDir = await workspace(t);
  const { createGuardian, readGuardianLedger, stableStringify, GUARDIAN_LEDGER_SCHEMA_VERSION } = await api();
  const guardian = await createGuardian({ registryRoot, stateDir });
  const fresh = await guardian.preflight(request);
  assert.equal(fresh.externalAccessPermitted, false);
  const [current] = await readGuardianLedger(stateDir);
  assert.equal(GUARDIAN_LEDGER_SCHEMA_VERSION, '3.0.0');
  assert.equal(current.schemaVersion, '3.0.0');
  assert.equal(current.payload.response.schemaVersion, '2.1.0');
  assert.deepEqual(await guardian.preflight(request), fresh);
  const ledger = path.join(stateDir, 'usage-ledger.jsonl');
  const input = path.join(stateDir, 'input.json');
  await writeFile(input, JSON.stringify(request));
  for (const versions of [['3.0.0', '2.1.0'], ['2.1.0', '3.0.0'], ['2.0.0'], ['unrecognized-version'], [undefined]]) {
    let previousHash = null;
    const raw = versions.map((schemaVersion, index) => {
      const { eventHash, ...body } = current;
      const unsigned = { ...body, eventId: `gev-mixed-${index}`, schemaVersion, previousHash };
      previousHash = createHash('sha256').update(stableStringify(unsigned)).digest('hex');
      return JSON.stringify({ ...unsigned, eventHash: previousHash });
    }).join('\n');
    await writeFile(ledger, raw);
    await assert.rejects(guardian.preflight(request), { code: 'GUARDIAN_LEDGER_INCOMPATIBLE_VERSION' });
    await assert.rejects(guardian.recordExecutionResult(outcome(request)), { code: 'GUARDIAN_LEDGER_INCOMPATIBLE_VERSION' });
    const run = spawnSync(process.execPath, [cli, 'preflight', registryRoot, stateDir, input], { cwd: stateDir, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.trim(), 'GUARDIAN_LEDGER_INCOMPATIBLE_VERSION');
    assert.deepEqual(await readFile(ledger), Buffer.from(raw));
  }
});

test('a malformed current ledger is not treated as fresh or replayable', async (t) => {
  const stateDir = await workspace(t);
  const { createGuardian, readGuardianLedger, stableStringify } = await api();
  const guardian = await createGuardian({ registryRoot, stateDir });
  await guardian.preflight(request);
  const ledger = path.join(stateDir, 'usage-ledger.jsonl');
  const [{ eventHash, ...event }] = await readGuardianLedger(stateDir);
  const invalid = { ...event, payload: { request, response: null } };
  const malformed = { ...invalid, eventHash: createHash('sha256').update(stableStringify(invalid)).digest('hex') };
  for (const raw of ['', ' \n', '{', JSON.stringify(malformed)]) {
    await writeFile(ledger, raw);
    await assert.rejects(guardian.preflight(request), { code: 'GUARDIAN_LEDGER_CORRUPT' });
    await assert.rejects(guardian.recordExecutionResult(outcome(request)), { code: 'GUARDIAN_LEDGER_CORRUPT' });
    assert.deepEqual(await readFile(ledger), Buffer.from(raw));
  }
});

test('malformed current ledger shapes fail closed on every locked entry point', async (t) => {
  const { edit, open, stateDir } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  await edit('source-registry', ({ sources: [source] }) => Object.assign(source, {
    discoveryRevision: '20260101', sha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64), httpStatus: 200,
    contentType: 'application/json', retrievedUrl: 'https://example.invalid/pricing',
    verificationMethod: 'manual-official-source-review', verificationNote: 'Synthetic fixture receipt',
  }));
  const { readGuardianLedger, stableStringify } = await api();
  const guardian = await open();
  const diagnostic = { ...call('diagnostic'), dryRun: true, externalNetwork: false };
  const permitted = call('permitted');
  const pending = call('pending');
  const original = await guardian.preflight(diagnostic);
  assert.equal(original.pricingSourceFreshness.sources[0].verificationMethod, 'manual-official-source-review');
  assert.deepEqual(await guardian.preflight(diagnostic), original);
  assert.equal((await guardian.preflight(permitted)).externalAccessPermitted, true);
  assert.equal((await guardian.recordExecutionResult(outcome(permitted))).reconciliationEventId.startsWith('gev-'), true);
  assert.equal((await guardian.preflight(pending)).externalAccessPermitted, true);
  assert.equal((await guardian.preflight(permitted)).decision, 'HARD_STOP');
  await assert.rejects(guardian.recordExecutionResult({}), /GUARDIAN_EXECUTION_RESULT_INVALID/);
  const originalEvents = await readGuardianLedger(stateDir);
  const ledger = path.join(stateDir, 'usage-ledger.jsonl');
  const failures = path.join(stateDir, 'guardian-failures.jsonl');
  const failureBytes = await readFile(failures);
  assert.ok(failureBytes.length);
  const cases = [
    ['summary missing state', 0, ({ response: r }) => { delete r.pricingSourceFreshness.state; }],
    ['summary invalid state', 0, ({ response: r }) => { r.pricingSourceFreshness.state = 'synthetic-invalid'; }],
    ['summary null', 0, ({ response: r }) => { r.pricingSourceFreshness = null; }],
    ['source element null', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0] = null; }],
    ['source element incomplete', 0, ({ response: r }) => { delete r.pricingSourceFreshness.sources[0].contentType; }],
    ['source element invalid state', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0].state = []; }],
    ['source element invalid confidence', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0].confidence = 'synthetic-invalid'; }],
    ['source element invalid method', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0].verificationMethod = 'synthetic-invalid'; }],
    ['source element invalid timestamp', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0].checkedAt = 'synthetic-invalid'; }],
    ['source element invalid count', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0].refreshWindowMs = -1; }],
    ['source element invalid digest', 0, ({ response: r }) => { r.pricingSourceFreshness.sources[0].sha256 = 'not-a-digest'; }],
    ['unexpected response field', 0, ({ response: r }) => { r.unexpected = true; }],
    ['financial snapshot missing field', 0, ({ response: r }) => { delete r.financialSnapshot.currency; }],
    ['quota snapshot invalid window', 0, ({ response: r }) => { r.quotaSnapshots[0].window = 'week'; }],
    ['request invalid nested binding', 0, ({ request: q }) => { q.resourceBinding = {}; }],
    ['request scope is not a string', 0, ({ request: q }) => { q.resourceScope = ['project']; }],
    ['request mutation class is not a string', 0, ({ request: q }) => { q.mutationClass = ['read']; }],
    ['execution status is not a string', 2, ({ result }) => { result.status = ['succeeded']; }],
    ['reconciliation missing field', 3, (payload) => { delete payload.consumedUnits; }],
    ['correction malformed freshness', 5, ({ response: r }) => { r.pricingSourceFreshness.state = false; }],
  ];
  const rechain = (events) => {
    let previousHash = null;
    return Buffer.from(events.map(({ eventHash, ...body }) => {
      assert.equal(body.schemaVersion, '3.0.0');
      const unsigned = { ...body, previousHash };
      previousHash = createHash('sha256').update(stableStringify(unsigned)).digest('hex');
      return JSON.stringify({ ...unsigned, eventHash: previousHash });
    }).join('\n') + '\n');
  };
  const code = 'GUARDIAN_LEDGER_CORRUPT';
  for (const [label, index, mutate] of cases) {
    await t.test(label, async () => {
      const events = structuredClone(originalEvents);
      mutate(events[index].payload);
      const bytes = rechain(events);
      await writeFile(ledger, bytes);
      for (const invoke of [
        () => readGuardianLedger(stateDir),
        () => guardian.preflight(diagnostic),
        () => guardian.preflight(call('new')),
        () => guardian.recordExecutionResult(outcome(permitted)),
        () => guardian.recordExecutionResult(outcome(pending)),
        () => guardian.recordExecutionResult({}),
      ]) {
        await assert.rejects(invoke, (error) => {
          assert.equal(error.name, 'GuardianLedgerError');
          assert.equal(error.code, code);
          assert.equal(error.message, code);
          assert.deepEqual(Object.keys(error).sort(), ['code', 'name']);
          return true;
        });
        assert.deepEqual(await readFile(ledger), bytes);
        assert.deepEqual(await readFile(failures), failureBytes);
      }
    });
  }
  const noFreshness = structuredClone(originalEvents);
  delete noFreshness[0].payload.response.pricingSourceFreshness;
  await writeFile(ledger, rechain(noFreshness));
  assert.deepEqual(await guardian.preflight(diagnostic), noFreshness[0].payload.response);
});

test('registry rejects traversal and links before loading', async (t) => {
  const dir = await workspace(t);
  const { loadGuardianRegistries } = await api();
  const pack = path.join(dir, 'pack');
  await cp(registryRoot, pack, { recursive: true });
  const alias = path.join(dir, 'alias');
  await symlink(pack, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const invalid = { name: 'GuardianRegistryError' };
  await t.test('raw parent segment', async () => {
    await assert.rejects(loadGuardianRegistries(`${pack}${path.sep}..${path.sep}pack`), invalid);
  });
  await t.test('linked root', async () => {
    await assert.rejects(loadGuardianRegistries(alias), invalid);
  });
  await t.test('linked ancestor', async () => {
    await cp(registryRoot, path.join(pack, 'child'), { recursive: true });
    await assert.rejects(loadGuardianRegistries(path.join(alias, 'child')), invalid);
  });
  await t.test('linked document', async () => {
    const file = path.join(pack, 'providers.v1.json');
    await rm(file);
    if (process.platform === 'win32') {
      // Junctions exercise Windows reparse rejection without administrator privilege.
      await symlink(pack, file, 'junction');
    } else {
      await symlink(path.join(registryRoot, 'providers.v1.json'), file, 'file');
    }
    await assert.rejects(loadGuardianRegistries(pack), invalid);
  });
});

test('registry pack pin matches one complete file set and rejects a valid mixed revision', async (t) => {
  const dir = await workspace(t);
  const { createGuardian, loadGuardianRegistries } = await api();
  const pack = path.join(dir, 'pack');
  await cp(registryRoot, pack, { recursive: true });
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const names = (await readdir(pack)).filter((file) => file !== 'request.json').sort();
  const entries = await Promise.all(names.map(async (file) => [file, digest(await readFile(path.join(pack, file)))]));
  const registryPackSha256 = digest(JSON.stringify(entries));
  const runCli = () => spawnSync(process.execPath, [cli, 'preflight', pack, path.join(dir, 'cli-state'),
    path.join(pack, 'request.json'), `--registry-sha256=${registryPackSha256}`], { cwd: dir, encoding: 'utf8' });
  const guardian = await createGuardian({ registryRoot: pack, stateDir: path.join(dir, 'state'), registryPackSha256 });
  assert.equal((await guardian.preflight(request)).externalAccessPermitted, false);
  const accepted = runCli();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.equal(JSON.parse(accepted.stdout).externalAccessPermitted, false);
  const policy = path.join(pack, 'policies.v1.json');
  const original = await readFile(policy, 'utf8');
  await writeFile(policy, JSON.stringify({ ...JSON.parse(original), policyVersion: 'synthetic-other-revision' }));
  assert.equal((await loadGuardianRegistries(pack)).policy.policyVersion, 'synthetic-other-revision');
  const mismatch = { message: 'GUARDIAN_REGISTRY_INVALID: registry pack SHA-256 did not match' };
  await assert.rejects(createGuardian({ registryRoot: pack, stateDir: path.join(dir, 'state'), registryPackSha256 }), mismatch);
  const refused = runCli();
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.equal(refused.stderr.trim(), 'GUARDIAN_FAILED: check input, explicit directories, policy and state');
  const fresh = await guardian.preflight({ ...request, requestId: 'gdn-example-pinned', lineageId: 'gln-example-pinned' });
  assert.equal(fresh.policyVersion, JSON.parse(original).policyVersion);
  await writeFile(policy, original);
  const service = path.join(pack, 'services.example.v1.json');
  await cp(service, path.join(pack, 'services.extra.v1.json'));
  await assert.rejects(loadGuardianRegistries(pack, registryPackSha256), mismatch);
});

test('exact decimal estimates distinguish cap equality from one increment above', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit, '0.070000000001', 7);
  const tooMuch = await (await open()).preflight(call('exact-over', { estimatedUnits: 100 }));
  assert.equal(tooMuch.estimatedCostMinor, 8);
  assert.equal(tooMuch.externalAccessPermitted, false);
  assert.deepEqual(tooMuch.reasonCodes, ['FINANCIAL_LIMIT_EXCEEDED']);
  await meter(edit, '0.07', 7);
  const equal = await (await open()).preflight(call('exact-at', { estimatedUnits: 100 }));
  assert.equal(equal.estimatedCostMinor, 7);
  assert.equal(equal.externalAccessPermitted, true);
  assert.deepEqual(equal.reasonCodes, ['FINANCIAL_LIMIT_WARNING']);
});

test('exact cap accounts for prior consumed and reserved costs', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit, 2, 7);
  const whole = await open();
  const spent = await whole.preflight(call('exact-spent'));
  assert.equal(spent.externalAccessPermitted, true);
  await whole.recordExecutionResult(outcome(spent, { actualCostMinor: 2 }));
  assert.equal((await whole.preflight(call('exact-held'))).externalAccessPermitted, true);
  await meter(edit, '0.030000000001', 7);
  const above = await (await open()).preflight(call('exact-exposed-above', { estimatedUnits: 100 }));
  assert.deepEqual(above.financialSnapshot, { currency: 'USD', consumedMinor: 2, reservedMinor: 2, requestedMinor: 4, hardLimitMinor: 7 });
  assert.deepEqual(above.reasonCodes, ['FINANCIAL_LIMIT_EXCEEDED']);
  await meter(edit, '0.03', 7);
  const at = await (await open()).preflight(call('exact-exposed-at', { estimatedUnits: 100 }));
  assert.deepEqual(at.financialSnapshot, { currency: 'USD', consumedMinor: 2, reservedMinor: 2, requestedMinor: 3, hardLimitMinor: 7 });
  assert.equal(at.externalAccessPermitted, true);
});

test('quantity strings multiply exactly and only the product is ceiled, including zero', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit, '0.8', 20);
  const guardian = await open();
  const decimal = await guardian.preflight(call('fractional', { estimatedUnits: '2.5' }));
  assert.equal(decimal.estimatedCostMinor, 2);
  assert.equal(decimal.externalAccessPermitted, true);
  const result = outcome(decimal, { actualUnits: '2.500', actualCostMinor: null });
  await assert.rejects(guardian.recordExecutionResult({ ...result, actualUnits: '2.500000000001' }), /RESULT_AMOUNT_MISMATCH/);
  await guardian.recordExecutionResult(result);
  assert.equal((await guardian.preflight(call('small', { estimatedUnits: '0.000000000001' }))).estimatedCostMinor, 1);
  const zero = await guardian.preflight(call('zero', { estimatedUnits: '0.0' }));
  assert.equal(zero.estimatedCostMinor, 0);
  assert.deepEqual(zero.reasonCodes, ['METERED_ESTIMATE_REQUIRED']);
  await meter(edit, '0.0', 20);
  const free = await (await open()).preflight(call('free', { estimatedUnits: 0 }));
  assert.equal(free.estimatedCostMinor, 0);
  assert.equal(free.externalAccessPermitted, true);
});

test('pricing and quantity inputs reject values outside the exact decimal contract', async (t) => {
  const { edit, open } = await configured(t);
  const { isGuardianPreflightRequest, isGuardianExecutionResult } = await api();
  for (const value of [0.07, -1, Number.MAX_SAFE_INTEGER + 1, '-0.1', '+0.1', '1e-1', '0.1 ', '0.1\n', ' 0.1', '00.1', '.1', '1.', '0.0000000000001', '9007199254740992.0', '0']) {
    await meter(edit, value);
    await assert.rejects(open(), { name: 'GuardianRegistryError' });
    assert.equal(isGuardianPreflightRequest(call('invalid-quantity', { estimatedUnits: value })), false);
    assert.equal(isGuardianExecutionResult(outcome(request, { actualUnits: value })), false);
  }
  for (const value of [NaN, Infinity, -Infinity]) {
    assert.equal(isGuardianPreflightRequest(call('invalid-quantity', { estimatedUnits: value })), false);
    assert.equal(isGuardianExecutionResult(outcome(request, { actualUnits: value })), false);
  }
});

test('unsafe estimates, projections and accumulated charges fail closed without rounding or saturation', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  const max = Number.MAX_SAFE_INTEGER;
  await meter(edit, '9007199254740991.000000000001', max);
  const roundedOverflow = await (await open()).preflight(call('ceiling-overflows'));
  assert.equal(roundedOverflow.estimatedCostMinor, null);
  assert.ok(roundedOverflow.reasonCodes.includes('PRICE_ESTIMATE_OUT_OF_RANGE'));
  await meter(edit, max, max);
  const guardian = await open();
  const productOverflow = await guardian.preflight(call('product-overflows', { estimatedUnits: 2 }));
  assert.equal(productOverflow.estimatedCostMinor, null);
  assert.ok(productOverflow.reasonCodes.includes('PRICE_ESTIMATE_OUT_OF_RANGE'));
  const at = await guardian.preflight(call('max-exact'));
  assert.equal(at.estimatedCostMinor, max);
  assert.equal(at.externalAccessPermitted, true);
  const sum = await guardian.preflight(call('projection-overflows'));
  assert.equal(sum.financialSnapshot.reservedMinor, max);
  assert.ok(sum.reasonCodes.includes('FINANCIAL_LIMIT_EXCEEDED'));
  assert.ok(sum.reasonCodes.includes('FINANCIAL_EXPOSURE_OUT_OF_RANGE'));
  await guardian.recordExecutionResult(outcome(at, { actualCostMinor: max }));
  await meter(edit, 0, max);
  const free = await open();
  const overage = await free.preflight(call('unexpected-overage'));
  assert.equal(overage.externalAccessPermitted, true);
  await free.recordExecutionResult(outcome(overage, { actualCostMinor: 1 }));
  await assert.rejects(free.preflight(call('accumulated-overflow')), { code: 'FINANCIAL_EXPOSURE_OUT_OF_RANGE' });
});

test('budget spans services while quota remains service-local', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  await edit('services.example', ({ services }) => services.push({ ...services[0], id: 'second-service' }));
  const guardian = await open();
  assert.equal((await guardian.preflight(call('first-service'))).externalAccessPermitted, true);
  const denied = await guardian.preflight(call('second-service', { service: 'second-service' }));
  assert.equal(denied.quotaSnapshots[0].reserved, 0);
  assert.equal(denied.financialSnapshot.reservedMinor, 6);
  assert.ok(denied.reasonCodes.includes('FINANCIAL_LIMIT_EXCEEDED'));
});

test('concurrent service requests serialize against the same budget', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  await edit('services.example', ({ services }) => services.push({ ...services[0], id: 'second-service' }));
  const [first, second] = await Promise.all([open(), open()]);
  const outcomes = await Promise.all([
    first.preflight(call('concurrent-first')),
    second.preflight(call('concurrent-second', { service: 'second-service' })),
  ]);
  assert.equal(outcomes.filter((item) => item.externalAccessPermitted).length, 1);
  assert.ok(outcomes.find((item) => !item.externalAccessPermitted).reasonCodes.includes('FINANCIAL_LIMIT_EXCEEDED'));
});

test('pending and late-settled charges cross UTC rollover without freeing budget', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  const january = await open();
  const permit = await january.preflight(call('january'));
  const february = await open('2026-02-01T00:00:00.000Z');
  const pending = await february.preflight(call('february-pending'));
  assert.equal(pending.financialSnapshot.reservedMinor, 6);
  assert.equal(pending.externalAccessPermitted, false);
  await february.recordExecutionResult(outcome(permit, { status: 'failed', actualCostMinor: 7 }));
  const settled = await february.preflight(call('february-settled'));
  assert.equal(settled.financialSnapshot.consumedMinor, 7);
  assert.equal(settled.financialSnapshot.reservedMinor, 0);
  assert.equal(settled.externalAccessPermitted, false);
  const march = await open('2026-03-01T00:00:00.000Z');
  assert.equal((await march.preflight(call('march'))).externalAccessPermitted, true);
});

test('cancelled results can release confirmed zero, consume a positive charge, or retain unknown exposure', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit, 6, 20);
  const guardian = await open();
  const unknown = await guardian.preflight(call('cancel-unknown'));
  const known = await guardian.preflight(call('cancel-known-zero'));
  const billable = await guardian.preflight(call('cancel-billable'));
  await guardian.recordExecutionResult(outcome(unknown, { status: 'cancelled', actualUnits: 0, actualCostMinor: null, currency: null }));
  await guardian.recordExecutionResult(outcome(known, { status: 'cancelled', actualUnits: 0 }));
  await guardian.recordExecutionResult(outcome(billable, { status: 'cancelled', actualCostMinor: 2 }));
  const current = await guardian.preflight(call('cancel-current', { dryRun: true, externalNetwork: false }));
  assert.equal(current.financialSnapshot.consumedMinor, 2);
  assert.equal(current.financialSnapshot.reservedMinor, 6);
  const february = await open('2026-02-01T00:00:00.000Z');
  const next = await february.preflight(call('cancel-next'));
  assert.equal(next.financialSnapshot.consumedMinor, 0);
  assert.equal(next.financialSnapshot.reservedMinor, 6);
  assert.equal(next.externalAccessPermitted, true);
});

test('budget and settlement reject inconsistent currency, amount, and time metadata', async (t) => {
  const { edit, open, stateDir } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  await edit('services.example', ({ services }) => services.push({ ...services[0], id: 'second-service', currency: 'EUR' }));
  const guardian = await open();
  const wrong = await guardian.preflight(call('wrong-currency', { service: 'second-service' }));
  assert.ok(wrong.reasonCodes.includes('FINANCIAL_CURRENCY_MISMATCH'));
  const permit = await guardian.preflight(call('correct-currency'));
  for (const invalid of [
    { actualCostMinor: 1, currency: 'EUR' }, { actualCostMinor: 0, currency: null },
    { actualCostMinor: Number.MAX_SAFE_INTEGER + 1 }, { actualCostMinor: null, actualUnits: 2 },
    { occurredAt: '2026-01-14T23:59:59.999Z' }, { occurredAt: '2026-01-15T00:00:00.001Z' },
  ]) {
    await assert.rejects(guardian.recordExecutionResult(outcome(permit, invalid)), /GUARDIAN_(EXECUTION_RESULT_INVALID|RESULT_.*MISMATCH)/);
  }
  const { readGuardianLedger } = await api();
  assert.equal((await readGuardianLedger(stateDir)).filter((event) => event.eventType === 'execution_result').length, 0);
  await edit('boundaries', ({ boundaries: [boundary] }) => { boundary.currency = 'EUR'; });
  const reloaded = await (await open()).preflight(call('changed-budget', { service: 'second-service' }));
  assert.ok(reloaded.reasonCodes.includes('FINANCIAL_CURRENCY_MISMATCH'));
  assert.equal(reloaded.externalAccessPermitted, false);
  // The original permit currency still binds a valid result after policy reload.
  await (await open()).recordExecutionResult(outcome(permit));
});

test('exact retry completes a durable result-only prefix without duplicating either event', async (t) => {
  const { edit, open, stateDir } = await configured(t);
  await enableSyntheticProject(edit);
  await meter(edit);
  const guardian = await open();
  const permit = await guardian.preflight(call('interrupted'));
  assert.equal(permit.externalAccessPermitted, true);
  const result = outcome(permit);
  const { withLedgerTransaction, readGuardianLedger } = await api();
  const durable = await withLedgerTransaction(stateDir, 500, (transaction) =>
    transaction.append('execution_result', result.occurredAt, { result }));
  // Model interruption after every event byte but before its line delimiter.
  const ledger = path.join(stateDir, 'usage-ledger.jsonl');
  const prefix = await readFile(ledger);
  assert.equal(prefix.at(-1), 10);
  await truncate(ledger, prefix.length - 1);
  const interrupted = await readFile(ledger);
  const reopened = await open();
  await assert.rejects(reopened.recordExecutionResult({ ...result, actualCostMinor: 1 }), /RESULT_CONFLICT/);
  assert.deepEqual(await readFile(ledger), interrupted);
  const receipt = await reopened.recordExecutionResult(result);
  assert.equal(receipt.resultEventId, durable.eventId);
  const completed = await readFile(ledger);
  assert.deepEqual(await reopened.recordExecutionResult(result), receipt);
  assert.deepEqual(await readFile(ledger), completed);
  const events = await readGuardianLedger(stateDir);
  assert.deepEqual((await readFile(ledger)).subarray(0, prefix.length), prefix);
  assert.deepEqual(events.filter((event) => ['execution_result', 'reconciliation'].includes(event.eventType))
    .map((event) => event.eventId), [durable.eventId, receipt.reconciliationEventId]);
  assert.equal((await reopened.preflight(call('after-recovery'))).externalAccessPermitted, true);
});

for (const [policy, shadowDecision] of [[[], 'ALLOW'], [['ALLOW'], 'WARN']]) {
  test(`policy-filtered ${shadowDecision} does not reserve quota or budget after reload`, async (t) => {
    const { edit, open } = await configured(t);
    await enableSyntheticProject(edit);
    await meter(edit);
    await edit('services.example', ({ services: [service] }) => { service.quota.minute = shadowDecision === 'WARN' ? 1 : 2; });
    await edit('policies', (doc) => { doc.externallyPermittedDecisions = policy; });
    const shadow = await (await open()).preflight(call('shadow'));
    assert.equal(shadow.decision, shadowDecision);
    assert.equal(shadow.externalAccessPermitted, false);
    await edit('policies', (doc) => { doc.externallyPermittedDecisions = ['ALLOW', 'WARN']; });
    const permitted = await (await open()).preflight(call('permitted'));
    assert.equal(permitted.quotaSnapshots[0].reserved, 0);
    assert.equal(permitted.financialSnapshot.reservedMinor, 0);
    assert.equal(permitted.externalAccessPermitted, true);
  });
}

test('runtime schemas reject malformed pack envelopes, objects, fields and cross-field combinations', async (t) => {
  const cases = [
    ['policies', (d) => { d.supportedEnvironments = 'offline'; }],
    ['policies', (d) => { d.activeApprovalRefs = 'apr-example-long'; }],
    ['policies', (d) => { d.approvalRequiredMutationClasses = 'read'; }],
    ['policies', (d) => { delete d.warningRatio; }],
    ['policies', (d) => { d.warningRatio = '0.8'; }],
    ['policies', (d) => { d.maximumAttemptsPerLineage = 1.5; }],
    ['policies', (d) => { d.lockTimeoutMs = 0; }],
    ['policies', (d) => { d.quotaWindows.day = 1; }],
    ['policies', (d) => { d.scopedOperationApprovals = [null]; }],
    ['policies', (d) => { d.unrecognized = true; }],
    ['boundaries', (d) => { d.boundaries[0].boundaryMode = 'audit-readonly'; }],
    ['boundaries', (d) => { d.boundaries[0].boundaryMode = 'audit-read-only'; }],
    ['boundaries', (d) => { d.boundaries[0].allowedEnvironments = 'offline'; }],
    ['boundaries', (d) => { d.boundaries[0].allowedEnvironments = ['other-env']; }],
    ['boundaries', (d) => { d.boundaries[0].monthlyFinancialLimitMinor = 100; }],
    ['boundaries', (d) => { d.boundaries[0].projectStatus = 'not-a-status'; }],
    ['account-identities', (d) => { d.accounts[0].permittedResourceScopes = 'project'; }],
    ['providers', (d) => { d.providers[0].accountGlobalBoundarySupported = 'false'; }],
    ['providers', (d) => { d.providers[0] = null; }],
    ['source-registry', (d) => { d.sources[0].url = 12; }],
    ['source-registry', (d) => { d.sources[0].verificationNote = 'incomplete-receipt'; }],
    ['services.example', (d) => { d.services[0].operations[0].mutationClass = 'reader'; }],
    ['services.example', (d) => { d.services[0].operations[0].resourceBinding = null; }],
    ['services.example', (d) => { d.services[0].quota.minute = '10'; }],
    ['services.example', (d) => { d.services[0].pricingMode = 'free'; }],
    ['services.example', (d) => { d.services[0].currency = 'usd'; }],
    ['services.example', (d) => { d.services[0].minorUnitsPerBillingUnit = 1; }],
    ['services.example', (d) => { d.unrecognized = true; }],
    ['compatibility', (d) => { d.legacyServiceAliases = []; }],
    ['compatibility', (d) => { d.unsupportedLegacyServices = [null]; }],
  ];
  for (const [index, [file, mutate]] of cases.entries()) {
    await t.test(`${file} malformed pack case ${index + 1}`, async (child) => {
      const { edit, open } = await configured(child);
      await enableSyntheticProject(edit);
      await edit(file, mutate);
      await assert.rejects(open(), { name: 'GuardianRegistryError' });
    });
  }
});

test('direct construction validates raw bundles and isolates them from later mutation', async (t) => {
  const stateDir = await workspace(t);
  const { GuardianEngine, loadGuardianRegistries } = await api();
  const registries = await loadGuardianRegistries(registryRoot);
  const options = { stateDir, registries, now: () => new Date(request.timestamp) };
  assert.throws(() => new GuardianEngine({ ...options, registries: null }), { name: 'GuardianRegistryError' });
  assert.throws(() => new GuardianEngine({ ...options, registries: {
    ...registries, policy: { ...registries.policy, externallyPermittedDecisions: 'ALLOW' },
  } }), { name: 'GuardianRegistryError' });
  const guardian = new GuardianEngine(options);
  registries.policy.supportedEnvironments.length = 0;
  assert.equal((await guardian.preflight(request)).decision, 'ALLOW');
});

test('policy rejects decision lists containing a non-permitting outcome', async (t) => {
  const { edit, open } = await configured(t);
  await edit('policies', (doc) => { doc.externallyPermittedDecisions = ['HARD_STOP']; });
  await assert.rejects(open(), /externally permitted decisions/i);
});

test('a repeated external preflight cannot reissue its earlier permit', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  assert.equal((await (await open()).preflight(external)).externalAccessPermitted, true);
  await edit('policies', (doc) => { doc.externallyPermittedDecisions = []; });
  const result = await (await open()).preflight(external);
  assert.equal(result.externalAccessPermitted, false);
  assert.equal(result.decision, 'HARD_STOP');
});

test('a pending reservation counts toward quota and can be reconciled', async (t) => {
  const { edit, open, stateDir } = await configured(t);
  await enableSyntheticProject(edit);
  await edit('services.example', ({ services: [service] }) => { service.quota.minute = 1; });
  const guardian = await open();
  assert.equal((await guardian.preflight(external)).externalAccessPermitted, true);
  const denied = await guardian.preflight({ ...external, requestId: 'gdn-second-example', lineageId: 'gln-second-example' });
  assert.equal(denied.decision, 'THROTTLE');
  assert.equal(denied.externalAccessPermitted, false);
  await guardian.recordExecutionResult({
    schemaVersion: request.schemaVersion, requestId: request.requestId, occurredAt: request.timestamp,
    status: 'succeeded', actualUnits: 1, actualCostMinor: 0, currency: 'USD', providerUsageRef: null, errorCode: null,
  });
  const { readGuardianLedger } = await api();
  assert.deepEqual((await readGuardianLedger(stateDir)).map((item) => item.eventType), [
    'preflight', 'preflight', 'execution_result', 'reconciliation',
  ]);
});

test('stale evidence blocks a verified synthetic project', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  const guardian = await open('2030-01-01T00:00:00.000Z');
  const result = await guardian.preflight(external);
  assert.equal(result.externalAccessPermitted, false);
  assert.ok(result.reasonCodes.includes('SOURCE_STALE_OR_UNVERIFIED'));
});

test('exact scoped approval rejects a mismatched request and reserves only once', async (t) => {
  const { edit, open } = await configured(t);
  await enableSyntheticProject(edit);
  const binding = {
    authenticationRef: 'example-credential-ref', resourceSha256: 'a'.repeat(64), requestSha256: 'b'.repeat(64),
    beforeSha256: 'c'.repeat(64), afterSha256: 'd'.repeat(64), sideEffectClass: 'session-restart',
  };
  const resourceBinding = {
    tenantRef: 'example-tenant', sessionRef: 'example-session', targetRef: 'example-target',
    targetSha256: binding.resourceSha256, requestSha256: binding.requestSha256,
  };
  const approval = {
    approvalRef: 'apr-example-scoped-write', provider: request.provider, accountRef: request.accountRef,
    service: request.service, operation: 'settings.update', actor: request.actor, runtime: request.runtime,
    environment: request.environment, costLane: request.costLane, customerOrInternalOwner: request.customerOrInternalOwner,
    authorityOwnerRef: 'example-admin', evidenceRef: 'example-evidence', mutationClass: 'write',
    startsAt: request.timestamp, expiresAt: '2026-01-15T00:10:00.000Z', maximumPermittedRequests: 1,
    binding, resourceBinding,
  };
  await edit('providers', ({ providers: [provider] }) => { provider.accountGlobalBoundarySupported = true; });
  await edit('account-identities', ({ accounts: [account] }) => { account.permittedResourceScopes.push('account-global'); });
  await edit('services.example', ({ services: [service] }) => service.operations.push(
    { id: 'settings.read', resourceScope: 'account-global', mutationClass: 'read' },
    { id: approval.operation, resourceScope: 'account-global', mutationClass: 'write', resourceBinding: 'required' },
  ));
  await edit('boundaries', ({ boundaries }) => {
    const { projectNumberRef, projectStatus, billingStatus, boundaryMode, ...base } = boundaries[0];
    boundaries.push({ ...base, resourceScope: 'account-global', projectRef: null,
      allowedOperations: ['example-service/settings.read'], allowedScopedMutationOperations: ['example-service/settings.update'] });
  });
  await edit('policies', (doc) => { doc.scopedOperationApprovals = [approval]; });
  const guardian = await open();
  const exact = { ...external, resourceScope: 'account-global', projectRef: null, operation: approval.operation,
    mutationClass: 'write', approvalRef: approval.approvalRef, operationBinding: binding, resourceBinding };
  const wrong = await guardian.preflight({ ...exact, requestId: 'gdn-wrong-example', lineageId: 'gln-wrong-example',
    operationBinding: { ...binding, requestSha256: 'e'.repeat(64) } });
  assert.ok(wrong.reasonCodes.includes('SCOPED_APPROVAL_BINDING_MISMATCH'));
  assert.equal(wrong.externalAccessPermitted, false);
  assert.equal((await guardian.preflight(exact)).externalAccessPermitted, true);
  const replay = await guardian.preflight(exact);
  assert.ok(replay.reasonCodes.includes('SCOPED_APPROVAL_REPLAY_DENIED'));
  const second = await guardian.preflight({ ...exact, requestId: 'gdn-second-example', lineageId: 'gln-second-example' });
  assert.ok(second.reasonCodes.includes('SCOPED_APPROVAL_ALREADY_RESERVED'));
  assert.equal(second.externalAccessPermitted, false);
});
