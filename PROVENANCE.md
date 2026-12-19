# Source and dependency notes

API Guardian is distributed under the [Apache License 2.0](LICENSE) (`Copyright 2026 Damilare`). See [NOTICE](NOTICE) for attribution.

The package ships fictional offline examples only and vendors no runtime dependencies. Development dependencies recorded in `package-lock.json` are TypeScript (Apache-2.0), Node.js type declarations (MIT), and Undici type declarations (MIT). Published build output under `dist/` is compiled directly from the TypeScript files listed below.

| File | Origin | SHA-256 |
| --- | --- | --- |
| `.gitignore` | Package source | `51c961c965c38290799a4d53561a7dee2212fe9093eea3d7f40ccb03a962aba2` |
| `LICENSE` | Apache Software Foundation, Apache-2.0 text | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |
| `NOTICE` | Project copyright notice | `9020820b794e3f4c27da214e6388ab732aa75b22bf722475ba7bbcae4acc4434` |
| `README.md` | Package documentation | See release archive checksums |
| `docs/architecture.md` | Package documentation | See release archive checksums |
| `docs/release.md` | Release checklist | See release archive checksums |
| `docs/threat-model.md` | Threat model documentation | See release archive checksums |
| `examples/offline/account-identities.v1.json` | Fictional example fixture | `34e4448238e4b70d4c488420fced0478c5a8a0b2a17064eb796f262fd36a9416` |
| `examples/offline/boundaries.v1.json` | Fictional example fixture | `e85c9906a138e91e2fc736cdbb3b219c7231f93307ca5652e4e6645b04da83d2` |
| `examples/offline/compatibility.v1.json` | Fictional example fixture | `5f51477cc7edf2a179ee471a27c72a45cd4aa48a04993ca1ed5202f446cf351d` |
| `examples/offline/policies.v1.json` | Fictional example fixture | `a0bb9dadb5c29b206cb3dba1e596883cd27a447f55516920ce70b8baf4ec2392` |
| `examples/offline/providers.v1.json` | Fictional example fixture | `9bbc5aa289c7d18c9d44b499f6fdd362177d908e289fec1ac4f17af7581bf5bc` |
| `examples/offline/request.json` | Fictional example fixture | `f76aede2a4325e7c5eb9a9a2c2d7de0c4cc7b5fe9de3abd701f7fa85edb012b4` |
| `examples/offline/services.example.v1.json` | Fictional example fixture | `1c4212f88ff5ffd941f7776edfb7529fe6cc97f0039c4e994ddf8c74066992bf` |
| `examples/offline/source-registry.v1.json` | Fictional example fixture | `5c989958b1e05ebbec3cd71ca53ef20aed856995881045fee455e449df9f730b` |
| `package-lock.json` | Locked dev dependency manifest | `afd3cc89b01c6d0c389ac1fdff66e03ead8b8e3e46aa0f29160ca50d35da4f06` |
| `package.json` | Package manifest | See release archive checksums |
| `src/catalog.ts` | Package source | `ec2835af950807a50e74fb836e378151f5e24029eaf4748f63f189d490e4f4c7` |
| `src/cli.ts` | Package source | `a5ebf13fd190ff4ffa61eff7745eafeec23f1ded920fcb35c4404f2c1bfba43a` |
| `src/contracts/index.ts` | Package source | `4f408fd5733a22d797eaf862a17b80fe4eeb761d5c3a962e4b709d2d18ad10ec` |
| `src/contracts/management-operation-catalog.ts` | Package source | `27581f71c7934cbdd62ee38d4e800cacd22018f72350d2d309cf84db7d5b1668` |
| `src/contracts/provider-catalog.ts` | Package source | `ac7b4c8aa7547b65f67d4f73acaafff37b6d3742fa93601764ee6e2898f9f6cf` |
| `src/engine.ts` | Package source | `9f8fa183cc2f074249eb567299cdd87942e50f9a7cf2629acdc324de11d347c1` |
| `src/index.ts` | Package source | `92dd680d776c07cda34d421c0cbbf30a636aabf68f51271decb588072e42e9b3` |
| `src/ledger.ts` | Package source | `6e78d88626ae03fa02b47893edacc097817d4c00d0006ce92f748aef70efd69d` |
| `src/registry.ts` | Package source | `4545bb6daf9fda3b5076a14757f4334afe5c409a1d0dff45692dd575fcc44cb7` |
| `test/source-freshness.test.ts` | Test suite | `451d12253f526cdb9b2c19b5c2e557a564d22546abe3380e07d0dbee21bbd4bf` |
| `test/standalone.test.mjs` | Test suite | `7a31b8588d68ca07b005fc0a349a846874b7076968cd57fa03e0cb2835ebff6f` |
| `tsconfig.json` | TypeScript compiler config | `740e9301bac7808400b81b8fe1942287dbcbe67e07e750433f432d3ea549beaf` |
| `PROVENANCE.md` | This file | — |
