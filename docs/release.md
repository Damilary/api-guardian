# Release checklist

Steps to verify before publishing a new version of `api-guardian` to GitHub (`Damilary/api-guardian`) or npm. See [LICENSE](../LICENSE), [NOTICE](../NOTICE), and [PROVENANCE.md](../PROVENANCE.md) for licensing and file details.

1. Run `npm ci --ignore-scripts`, `npm run typecheck`, `npm test`, and `npm pack` on supported Node.js versions (`>=22.18`).
2. Install the packed `.tgz` in a clean directory and smoke-test both the ESM import and the `api-guardian` CLI with the fictional offline fixtures.
3. Check the packed file list, `npm audit`, and dependency licenses. Confirm no credentials, live config, or unrelated files are included in the tarball or git history.
4. Record the tarball checksum, tag the release commit, and verify the published tag and package contents match the tested build.
