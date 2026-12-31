# Contributing

Use Node.js 22.18.0 or later and npm. From a clean source checkout run `npm ci --ignore-scripts`, `npm run typecheck`, `npm run build`, `npm test`, and `npm pack --dry-run`. If working offline, preseed the locked development dependencies and add `--offline` to the install command.

Keep changes focused, explain behavior changes in the PR, and add focused tests. Use fictional test data and fresh local state. Do not include credentials, real provider configuration, operational ledgers, or generated build output in a contribution. Follow the [code of conduct](CODE_OF_CONDUCT.md); send security reports through the [private reporting process](SECURITY.md).

Only submit material you are authorized to contribute under the [Apache License 2.0](LICENSE). Preserve required notices.
