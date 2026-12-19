import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

const attempt = (label, overrides = {}) => ({ ...external, requestId: `gdn-example-${label}`, lineageId: `gln-example-${label}`, ...overrides });
const resultFor = (permit, overrides = {}) => ({
  schemaVersion: request.schemaVersion, requestId: permit.requestId, occurredAt: request.timestamp,
  status: 'succeeded', actualUnits: 1, actualCostMinor: 0, currency: 'USD', providerUsageRef: null, errorCode: null,
  ...overrides,
});

async function paidProject(edit) {
  await enableSyntheticProject(edit);
  await edit('services.example', ({ services }) => {
    Object.assign(services[0], { pricingMode: 'metered', minorUnitsPerBillingUnit: 4 });
    services.push({ ...services[0], id: 'other-service' });
  });
  await edit('boundaries', ({ boundaries: [boundary] }) => Object.assign(boundary, { currency: 'USD', monthlyFinancialLimitMinor: 20 }));
}

test('financial reservations span services without sharing service quota', async (t) => {
  const { edit, open } = await configured(t);
  await paidProject(edit);
  const engine = await open();
  assert.equal((await engine.preflight(external)).externalAccessPermitted, true);
  const next = await engine.preflight(attempt('other', { service: 'other-service' }));
  assert.equal(next.financialSnapshot.reservedMinor, 4);
  assert.equal(next.quotaSnapshots[0].reserved, 0);
  const over = await engine.preflight(attempt('other-over-limit', { service: 'other-service', estimatedUnits: 4 }));
  assert.equal(over.decision, 'HARD_STOP');
  assert.equal(over.externalAccessPermitted, false);
  assert.ok(over.reasonCodes.includes('FINANCIAL_LIMIT_EXCEEDED'));
});

for (const [units, price, estimate, permitted] of [
  [100, 0.07, 7, true], [100.01, 0.07, 8, false], [1e7, 7e-7, 7, true],
]) {
  test(`decimal pricing of ${units} at ${price} against a cap of 7`, async (t) => {
    const { edit, open } = await configured(t);
    await paidProject(edit);
    await edit('services.example', ({ services: [service] }) => { service.minorUnitsPerBillingUnit = price; });
    await edit('boundaries', ({ boundaries: [boundary] }) => { boundary.monthlyFinancialLimitMinor = 7; });
    const response = await (await open()).preflight({ ...external, estimatedUnits: units });
    assert.equal(response.estimatedCostMinor, estimate);
    assert.equal(response.externalAccessPermitted, permitted);
    assert.ok(response.reasonCodes.includes(permitted ? 'FINANCIAL_LIMIT_WARNING' : 'FINANCIAL_LIMIT_EXCEEDED'));
  });
}

test('rollover carries pending cost and attributes billable failure to result month', async (t) => {
  const { edit, open } = await configured(t);
  await paidProject(edit);
  const feb = '2026-02-01T00:00:00.000Z';
  await (await open()).preflight(external);
  const engine = await open(feb);
  assert.equal((await engine.preflight(attempt('feb', { service: 'other-service' }))).financialSnapshot.reservedMinor, 4);
  await engine.recordExecutionResult(resultFor(external, { status: 'failed', occurredAt: feb, actualCostMinor: 7 }));
  const snapshot = (await engine.preflight(attempt('after', { service: 'other-service' }))).financialSnapshot;
  assert.equal(snapshot.consumedMinor, 7);
  assert.equal(snapshot.reservedMinor, 4);
});

test('result money must be denominated in the currency of its permit', async (t) => {
  const { edit, open } = await configured(t);
  await paidProject(edit);
  const engine = await open();
  await engine.preflight(external);
  await assert.rejects(engine.recordExecutionResult(resultFor(external, { actualCostMinor: 2, currency: 'EUR' })), /RESULT_CURRENCY_MISMATCH/);
  await assert.rejects(engine.recordExecutionResult(resultFor(external, { currency: null })), /RESULT_CURRENCY_MISMATCH/);
  await assert.rejects(engine.recordExecutionResult(resultFor(external, { actualCostMinor: Number.MAX_SAFE_INTEGER + 1 })), /RESULT_COST_OUT_OF_RANGE/);
  await assert.rejects(engine.recordExecutionResult(resultFor(external, { occurredAt: '2026-01-14T23:59:59.999Z' })), /RESULT_OUTSIDE_PERMIT_TIMELINE/);
  assert.equal((await engine.preflight(attempt('still-pending'))).financialSnapshot.reservedMinor, 4);
});

test('unknown cost on a terminal outcome retains the estimate as consumed', async (t) => {
  const { edit, open, stateDir } = await configured(t);
  await paidProject(edit);
  const engine = await open();
  await engine.preflight(external);
  await engine.recordExecutionResult(resultFor(external, { status: 'cancelled', actualCostMinor: null, currency: null }));
  const { readGuardianLedger } = await api();
  assert.equal((await readGuardianLedger(stateDir)).at(-1).payload.consumedCostMinor, 4);
  const snapshot = (await engine.preflight(attempt('after-cancel'))).financialSnapshot;
  assert.equal(snapshot.consumedMinor, 4);
  assert.equal(snapshot.reservedMinor, 0);
});

test('a boundary currency change does not release an unresolved reservation', async (t) => {
  const { edit, open } = await configured(t);
  await paidProject(edit);
  await (await open()).preflight(external);
  await edit('boundaries', ({ boundaries: [boundary] }) => { boundary.currency = 'EUR'; });
  await edit('services.example', ({ services }) => { for (const service of services) service.currency = 'EUR'; });
  const next = await (await open()).preflight(attempt('currency-change'));
  assert.equal(next.externalAccessPermitted, false);
  assert.ok(next.reasonCodes.includes('FINANCIAL_HISTORY_INCONSISTENT'));
});

for (const [label, list, decision] of [['shadow-warn', ['ALLOW'], 'WARN'], ['shadow-empty', [], 'ALLOW']]) {
  test(`${label} does not reserve after policy reload`, async (t) => {
    const { edit, open } = await configured(t);
    await paidProject(edit);
    await edit('services.example', ({ services: [service] }) => { service.quota.minute = decision === 'WARN' ? 1 : 3; });
    await edit('policies', (doc) => { doc.externallyPermittedDecisions = list; });
    const shadow = await (await open()).preflight(external);
    assert.equal(shadow.decision, decision);
    assert.equal(shadow.externalAccessPermitted, false);
    await edit('policies', (doc) => { doc.externallyPermittedDecisions = ['ALLOW', 'WARN']; });
    const next = await (await open()).preflight(attempt('after-reload'));
    assert.equal(next.quotaSnapshots[0].reserved, 0);
    assert.equal(next.financialSnapshot.reservedMinor, 0);
    assert.equal(next.externalAccessPermitted, true);
  });
}

test('registry loading rejects an unrecognized project boundary mode', async (t) => {
  const { edit, open } = await configured(t);
  await edit('boundaries', ({ boundaries: [boundary] }) => { boundary.boundaryMode = 'unknown-mode'; });
  await assert.rejects(open(), /GUARDIAN_REGISTRY_INVALID.*boundaryMode/);
});

for (const field of ['activeApprovalRefs', 'approvalRequiredMutationClasses', 'supportedEnvironments']) {
  test(`registry loading requires an array for policy ${field}`, async (t) => {
    const { edit, open } = await configured(t);
    await edit('policies', (doc) => { doc[field] = 'not-an-array'; });
    await assert.rejects(open(), new RegExp(`GUARDIAN_REGISTRY_INVALID.*${field}`));
  });
}

test('direct construction rejects malformed policy and snapshots valid registries', async (t) => {
  const { GuardianEngine, loadGuardianRegistries } = await api();
  const stateDir = await workspace(t);
  const registries = await loadGuardianRegistries(registryRoot);
  assert.throws(() => new GuardianEngine({ stateDir, registries: { ...registries, policy: { ...registries.policy, lockTimeoutMs: '2000' } } }), /GUARDIAN_REGISTRY_INVALID.*lockTimeoutMs/);
  const engine = new GuardianEngine({ stateDir, registries, now: () => new Date(request.timestamp) });
  registries.policy.supportedEnvironments.length = 0;
  assert.equal((await engine.preflight(request)).decision, 'ALLOW');
});

async function checkResultRetry(t, tail) {
  const { edit, open, stateDir } = await configured(t);
  await paidProject(edit);
  await (await open()).preflight(external);
  const feb = '2026-02-01T00:00:00.000Z';
  const engine = await open(feb);
  const result = resultFor(external, { status: 'failed', occurredAt: feb, actualCostMinor: 7 });
  const { withLedgerTransaction } = await import('../dist/ledger.js');
  const { readGuardianLedger, GUARDIAN_LEDGER_FILE } = await api();
  // Simulate interruption at the durable event boundary using the real appender.
  const written = await withLedgerTransaction(stateDir, 5000, (tx) => tx.append('execution_result', result.occurredAt, { result }));
  const ledgerPath = path.join(stateDir, GUARDIAN_LEDGER_FILE);
  const intact = await readFile(ledgerPath, 'utf8');
  const prefix = tail === 'terminated' ? intact : intact.slice(0, tail === 'torn' ? -2 : -1);
  if (tail !== 'terminated') await writeFile(ledgerPath, prefix);
  if (tail === 'torn') {
    await assert.rejects(engine.recordExecutionResult(result), /GUARDIAN_LEDGER_CORRUPT/);
    assert.equal(await readFile(ledgerPath, 'utf8'), prefix);
    return;
  }
  await assert.rejects(engine.recordExecutionResult({ ...result, actualUnits: 2 }), /RESULT_CONFLICT/);
  assert.equal(await readFile(ledgerPath, 'utf8'), prefix);
  assert.equal((await readGuardianLedger(stateDir)).length, 2);
  const [first, second] = await Promise.all([engine.recordExecutionResult(result), engine.recordExecutionResult(result)]);
  assert.equal(first.resultEventId, written.eventId);
  assert.deepEqual(second, first);
  const events = await readGuardianLedger(stateDir);
  assert.deepEqual(events.map(({ eventType }) => eventType), ['preflight', 'execution_result', 'reconciliation']);
  assert.deepEqual(events[1], written);
  assert.equal(events[2].previousHash, written.eventHash);
  assert.equal(first.reconciliationEventId, events[2].eventId);
  assert.equal(events[2].payload.consumedCostMinor, 7);
  const financial = (await engine.preflight(attempt('after-retry'))).financialSnapshot;
  assert.equal(financial.reservedMinor, 0);
  assert.equal(financial.consumedMinor, 7);
}

for (const tail of ['terminated', 'unterminated', 'torn']) {
  test(`exact result retry with a ${tail} ledger tail`, (t) => checkResultRetry(t, tail));
}

test('policy rejects decision lists containing a non-permitting outcome', async (t) => {
  const { edit, open } = await configured(t);
  await edit('policies', (doc) => { doc.externallyPermittedDecisions = ['HARD_STOP']; });
  await assert.rejects(open(), /externallyPermittedDecisions/);
});

for (const schemaVersion of ['2.0.0', '2.1.0']) {
  test(`ledger ${schemaVersion} stays inspectable but cannot be used for new decisions`, async (t) => {
    const stateDir = await workspace(t);
    const { createGuardian, GUARDIAN_LEDGER_FILE, readGuardianLedger, stableStringify } = await api();
    const unsigned = { schemaVersion, eventId: 'gev-example-old', eventType: 'correction',
      occurredAt: request.timestamp, previousHash: null, payload: { requestId: request.requestId } };
    const event = { ...unsigned, eventHash: createHash('sha256').update(stableStringify(unsigned)).digest('hex') };
    const ledger = path.join(stateDir, GUARDIAN_LEDGER_FILE);
    const contents = `${JSON.stringify(event)}\n`;
    await writeFile(ledger, contents);
    assert.deepEqual(await readGuardianLedger(stateDir), [event]);
    const guardian = await createGuardian({ registryRoot, stateDir });
    await assert.rejects(guardian.preflight(request), /GUARDIAN_LEDGER_MIGRATION_REQUIRED/);
    await assert.rejects(guardian.recordExecutionResult(resultFor(request)), /GUARDIAN_LEDGER_MIGRATION_REQUIRED/);
    assert.equal(await readFile(ledger, 'utf8'), contents);
  });
}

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
    const { projectNumberRef, projectStatus, billingStatus, boundaryMode, ...common } = boundaries[0];
    boundaries.push({ ...common, resourceScope: 'account-global', projectRef: null,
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
