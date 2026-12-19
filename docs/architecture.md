# Architecture and opt-in deployment

| Layer | Responsibility |
| --- | --- |
| Contracts | Versioned request, scope/binding, decision, execution-result and audit events; validation and provider/management catalog shapes. |
| Registry and policy | Explicit directory containing `providers.v1.json`, `services.*.v1.json`, `source-registry.v1.json`, `account-identities.v1.json`, `boundaries.v1.json`, `policies.v1.json` and `compatibility.v1.json`. Start with the shapes in `examples/offline`; author and verify separate packs for real workloads. |
| Engine | Preflight, per-request and per-lineage checks, boundary and operation matching, source/freshness and budget checks, reservation and reconciliation. |
| Approval workflow | Policy input supplied by the operator. Generic approval references do not grant scoped access. Account-global configuration writes require a separate exact one-shot approval bound to actor, runtime, scope, operation, and digests within a short time window. Existing v2 scoped writes acknowledge `session-restart`. |
| Ledger | Local hash-linked JSONL events (`preflight`, `execution_result`, `reconciliation`, `correction`); separate failure journal. No remote audit sink is installed. |
| Catalog | Optional provider metadata validation and preview; management taxonomy contracts are descriptive only. Catalog registration/import does not grant permission. Pack authoring and source verification are separate from engine execution. |
| Adapters | ESM library and local JSON CLI. Provider clients, canaries, credential-store adapters, webhooks, daemons, and MCP servers are out of scope for this package. |

## Independent deployment patterns

- **Offline CLI/CI:** explicitly run preflight with a fictional or independently verified read-only pack in a job-local state directory. Collect the JSON decision as diagnostics, not authorization. No credentials or network required for the shipped example.
- **Single-host executor:** only after the workflow owner opts in for named operations, initialize the library with a reviewed policy directory and dedicated state directory. A trusted executor constructs metadata, calls preflight immediately before dispatch, checks the decision with its existing controls, dispatches at most once, then records the outcome. Do not share state among unrelated trust domains. Reload reviewed config as a new engine instance; coordinate policy rotation with in-flight work.
- **Optional security review or audit pipeline:** use policy evaluation and readback for a named workload; authorize neither a live operation nor a new boundary just because the reviewer or host is present. Hosts that do not opt in need no dependency or config change.
- **Remote or MCP adapters:** not included. Add a network wrapper only with separate caller authentication, trusted request construction, tenant/state isolation, input bounds, narrow capabilities, and fail-closed transport rather than exposing the local CLI directly.

## Local accounting rules

- Quota windows are UTC calendar minutes/days, keyed by provider, account, scope, project (or null), and service. Both pending and settled permits count as one request in their preflight window. Shadow decisions never reserve, including when a policy is reloaded.
- The financial budget key omits service: it is the provider/account/scope/project tuple in one ledger, pooling services, environments and cost lanes. A configured cap and its currency must be set together; there is no currency conversion. A capped boundary only admits services in its currency. Do not change identity aliases or split a budget over multiple state directories.
- Unresolved estimates carry across UTC months. Settled cost is attributed to the UTC month of the result's trusted occurrence timestamp, which must fall between the permit and recording. Every outcome can be billable: explicit actual cost (including zero) replaces the estimate; an absent actual conservatively uses the estimate. A reported amount requires the permit currency. An outcome with unknown cost is not proof that the provider charged nothing.
- Inconsistent denominated history blocks external admission rather than pooling unlike units. A blocked response can show only the computable subtotal; never use it as an authoritative balance. Provider-side billing, independent authorization for project writes, quotas and alerts remain necessary.
- Pricing interprets each finite, nonnegative numeric quantity and unit price as its shortest round-trippable JavaScript decimal, including scientific notation. It multiplies those decimals exactly and rounds up once to whole minor units. Estimates above `Number.MAX_SAFE_INTEGER` are rejected. This does not recover precision lost while parsing JSON or computing an input before passing it to Guardian.

## Ledger compatibility

New `usage-ledger.jsonl` events use envelope version `3.0.0`, independently of the unchanged `2.1.0` request and result contracts. `readGuardianLedger` can inspect hash-valid `2.0.0` and `2.1.0` events, but a transaction whose history contains any of them fails with `GUARDIAN_LEDGER_MIGRATION_REQUIRED` before calculating a decision, retrying a result, or appending a usage event. This applies even to completed and offline-only histories; old and new writers must not share a state directory.

There is no automatic migration. Stop dispatch and keep the original ledger intact. Audit pending permits, one-shot approvals, and outcomes/costs against trusted executor and provider records (including in-flight spend across month boundaries) before running an approved cutover that carries those obligations forward. Leave envelope versions, history, and uncertain state untouched.

## Recover a partially recorded result

1. Stop further dispatch for the affected operation. Preserve the original state directory and take an authorized backup while writers are quiescent. Confirm the main ledger's hash chain and whether an `execution_result` is present. Verify the outcome using the executor's trusted record without re-running the operation.
2. If the current-version chain is valid and the execution event exists without its reconciliation, retry `recordExecutionResult` (CLI: `record-result`) with the exact original result payload and the same state directory. It keeps the original event and hash, inserting a line separator if the complete event has none, and appends only the missing reconciliation under the lock. Exact retry after completion returns the same two event IDs; a changed payload is rejected. A durable result already contributes to usage while reconciliation is pending.
3. Confirm exactly one execution and one reconciliation for the request in the chain. If the ledger is corrupt, there is a stale lock, or the stored result is inconsistent or conflicts with trusted evidence, stop and escalate to the state owner. Do not delete or rewrite ledger rows, clear a potentially active lock, start a new ledger, or re-dispatch to make a retry pass. Torn JSONL writes and stale locks are not automatically repaired.
