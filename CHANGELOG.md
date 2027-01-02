# Changelog

All notable changes to `api-guardian` will be documented in this file.

## [0.1.2] - 2027-01-02

### Changed
- Scoped package name to `@veloce-creative/api-guardian` with npm-safe `bin` path (`dist/cli.js`) and CI-only `--provenance`.
- Added npm install and `npx` usage instructions to `README.md`.
- First release published via GitHub Actions OIDC Trusted Publishing (zero stored `NPM_TOKEN`).

## [0.1.1] - 2026-12-31

### Added
- Offline ledger validation and lock cleanup.
- Exact decimal accounting and immutable fixture-pack pinning.
- Windows inspector checks and deterministic code-unit ordering for ledger hashing.
- Cross-platform CI matrix verification on Ubuntu and Windows with Node 22.18.0, 24, and 26.

### Changed
- Preserved Apache-2.0 licensing and updated attribution, source/install documentation, and community files.
