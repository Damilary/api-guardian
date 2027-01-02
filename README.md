# API Guardian

Local API policy and cost preflight for Node.js. Pass it a proposed request and a directory of policy files, and it checks account boundaries, approvals, source freshness, quotas, and cost limits before recording the decision in a local JSONL ledger. It never sends the request, resolves credentials, or installs an execution hook. No registry, state path, or integration is enabled by default.

## Why I built this

When I started running scripted workflows and AI agents against metered external APIs, the main failure mode was quiet drift: a loop hitting the wrong account, burning through a monthly budget cap, or firing a write call before anyone approved it. I built API Guardian as a local-first preflight gate so every proposed request is checked against plain policy files, account boundaries, approvals, quotas, and cost limits, then logged to a JSONL ledger before anything reaches the network.

## Install from npm

```sh
npm install @veloce-creative/api-guardian
# or run the CLI directly
npx @veloce-creative/api-guardian --help
```

## Try it offline

Requires Node.js 22.18.0 or later. Use a trusted runner; on Windows see the [startup contract](docs/windows-inspector.md).

**From a source checkout or source archive:** install the locked development dependencies and build before running the CLI. For an offline build, preseed the npm cache and add `--offline` to `npm ci`.

```sh
npm ci --ignore-scripts
npm run build
node dist/cli.js preflight "$PWD/examples/offline" "$PWD/.work/demo-state" examples/offline/request.json --registry-sha256=20d83f18633db23bdc39910a2cde4cfdbd5a82b23446e7a6719ce8e11d5dd9b9
```

**From an npm tarball:** the `.tgz` contains built JavaScript, declarations and fictional examples, not source tests or the compiler. Install it from a separate npm project (`npm install --ignore-scripts /path/to/veloce-creative-api-guardian-0.1.1.tgz`); there is no build or test step. Run the installed CLI using the bundled example or explicit paths to your own reviewed fixture:

```sh
npm exec --offline -- api-guardian preflight "$PWD/node_modules/@veloce-creative/api-guardian/examples/offline" "$PWD/.work/demo-state" node_modules/@veloce-creative/api-guardian/examples/offline/request.json --registry-sha256=20d83f18633db23bdc39910a2cde4cfdbd5a82b23446e7a6719ce8e11d5dd9b9
```

In PowerShell, replace `$PWD` in each absolute directory argument with `$($PWD.Path)`. The bundled pack is fictional and permits no external access. Expect `decision: "ALLOW"` and `externalAccessPermitted: false` while its fictional source window is current. Use dedicated state only for genuinely fresh diagnostics. Do not use the demo or its fabricated source metadata for live traffic.

**No ledger migration:** Version 0.1.1 uses usage-ledger envelope `3.0.0` with locale-independent hash serialization. Do not reuse 0.1.0 or prerelease ledgers; preserve their bytes. Incompatible or corrupt state returns a typed error and no decision or totals. Never clear, relabel, rotate, or switch ledgers to regain budget. Request, result, response and registry envelopes remain at `2.1.0`.

**Exact pricing:** Use nonnegative safe-integer Numbers for whole rates and quantities, and decimal strings such as `"0.07"` for fractional ones. Fractional Numbers are rejected. Rates are in minor currency units per usage unit; the engine rounds up once after exact multiplication.

## Library and CLI

```js
import { createGuardian } from '@veloce-creative/api-guardian';

const guardian = await createGuardian({ registryRoot, stateDir, registryPackSha256 });
const decision = await guardian.preflight(request);
```

The ESM package includes TypeScript declarations, contract validators, registry helpers and ledger readers. `recordExecutionResult` records and reconciles a separately executed operation; API Guardian does not dispatch it.

The `api-guardian` CLI exposes `preflight` and `record-result`. Both take an explicit registry directory, state directory and JSON input file. `preflight` exits `0` for `ALLOW` or `WARN` (including offline simulation), `2` for any other policy decision, and `1` for input, usage or operational errors. **Do not use exit codes or fixture decisions to authorize requests.** `record-result` exits `0` on successful recording or `1` on error.

## Documentation

- [Architecture, accounting and recovery](docs/architecture.md)
- [Threat model and limitations](docs/threat-model.md)
- [Release process](docs/release.md)
- [Source provenance](PROVENANCE.md)

## Author and license

Built by Abdulrahman Damilare Jimoh ([Veloce Creative](https://github.com/veloce-creative)). Licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE).
