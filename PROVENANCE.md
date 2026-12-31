# Source and dependency notes

Copyright 2026 Abdulrahman Damilare Jimoh / Veloce Creative. API Guardian is distributed under the [Apache License 2.0](LICENSE); see [NOTICE](NOTICE) for attribution.

The public Git tree at the release commit is the source inventory. It contains TypeScript sources under `src/`, fictional examples under `examples/offline/`, and tests and synthetic historical ledger fixtures under `test/`. The npm tarball contains `dist/`, compiled directly from the TypeScript source, the fictional examples, documentation and distribution notices. Source tests, historical ledger fixtures and development dependencies are not shipped in the npm tarball.

The package has no runtime dependencies. `package-lock.json` records exact versions and integrity values for the development dependencies: TypeScript (Apache-2.0), Node.js type declarations (MIT), and Undici type declarations (MIT). See the [release checklist](docs/release.md) for artifact verification.
