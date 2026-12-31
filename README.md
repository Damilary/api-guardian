# API Guardian

Local API policy and cost preflight for Node.js. Pass it a proposed request and a directory of policy files, and it checks account boundaries, approvals, source freshness, quotas, and cost limits before recording the decision in a local JSONL ledger.

API Guardian runs strictly locally. It never sends the outgoing request, looks up credentials, or installs runtime hooks, and it ships without default registries, state paths, or active integrations.

## Why I built this

When I started running scripted workflows and AI agents against metered external APIs, the main failure mode was quiet drift: a loop hitting the wrong account, burning through a monthly budget cap, or firing a write call before anyone approved it. I built API Guardian as a local-first preflight gate so every proposed request is checked against plain policy files, account boundaries, approvals, quotas, and cost limits, then logged to a JSONL ledger before anything reaches the network.

## Quick start (offline)

Requires Node.js 22.18+ and npm. From this directory:

```sh
npm ci --ignore-scripts
npm test
node dist/cli.js preflight "$PWD/examples/offline" "$PWD/.work/demo-state" examples/offline/request.json
```

On Windows PowerShell, pass absolute paths for both directories:

```powershell
node dist/cli.js preflight "$($PWD.Path)/examples/offline" "$($PWD.Path)/.work/demo-state" examples/offline/request.json
```

The bundled example registry uses fictional data with no verified accounts and blocks external access. While its example source window is valid, expect `decision: "ALLOW"` and `externalAccessPermitted: false`. The state directory is created on first run; use a separate absolute path for each workload and author your own policy pack for real traffic.

## Library and CLI

```js
import { createGuardian } from 'api-guardian';

const guardian = await createGuardian({ registryRoot, stateDir }); // trusted absolute paths
const decision = await guardian.preflight(request);                // Guardian v2 contract
```

The ESM package includes TypeScript declarations, contract validators, registry helpers, and ledger readers. After your executor runs an operation separately, call `guardian.recordExecutionResult(result)` to record and reconcile it. Build request metadata in your executor from authenticated context and the actual outgoing request.

Older `2.0.0` and `2.1.0` usage ledgers remain readable for inspection, but new writes require a `3.0.0` ledger. See [ledger compatibility and recovery](docs/architecture.md#ledger-compatibility) before reusing an existing state directory.

The `api-guardian` CLI exposes two commands: `preflight` and `record-result`. Both take an explicit registry directory, state directory, and JSON input file.

- `preflight` exits `0` for `ALLOW` or `WARN` (including offline simulation), `2` for any other policy decision, and `1` for input, usage, or operational errors. Always check `externalAccessPermitted === true` for the exact request alongside your own authentication and authorization checks; never rely on the exit code alone. Treat missing, stale, mismatched, or indeterminate results as denials, and reconcile whether an operation ran before retrying a consumed permit.
- `record-result` exits `0` when the result is saved or `1` on error.

## Documentation

- [Architecture, accounting, and recovery](docs/architecture.md)
- [Threat model and limitations](docs/threat-model.md)
- [Release process](docs/release.md)
- [Source provenance](PROVENANCE.md)

## Author and license

Built by Abdulrahman Damilare Jimoh ([Veloce Creative](https://github.com/veloce-creative)). Licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE).
