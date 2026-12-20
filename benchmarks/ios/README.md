# iOS native verification

Builds isolated iOS test targets with synthetic fixtures and a separate application identifier.

## Physical-device package

Use macOS with Xcode, XcodeGen, Node.js, pnpm, Python 3, and Rust's `aarch64-apple-ios` target installed. Install the repository's dependencies with `pnpm install --frozen-lockfile` and initialize the product's Apple project with `pnpm exec tauri ios init --ci`. Run from the repository root:

```sh
TAURI_ENV_PLATFORM=ios python3 benchmarks/ios/buildTestLab.py
```

The command builds and checks arm64 iPhoneOS artifacts with a minimum iOS version of 16.4. It writes these files under `artifacts/`:

- `RisuNest-ios-testlab.zip`, containing the app, UI test runner, and `.xctestrun`
- `RisuNest-ios-device-agent.ipa`, an agent build that is not a distribution build
- `testlab-package.json`, containing the Xcode version, target, signing type, file sizes, and SHA-256 hashes

Use a fresh `artifacts/testlab-build` directory for each run. The packages use ad-hoc signing and are not distribution builds. Package generation does not run a device test or contact a remote test service.

## Schema upgrade and restart

Run `testSchemaUpgradeAndRestart` alone on a fresh benchmark installation. Use a checkpointed synthetic v1 library with one generation, completed onboarding, modules and presets. Never use an installed profile or personal library.

1. Copy the standalone database to `schema-v1.sqlite` and run `python3 benchmarks/ios/schemaFixture.py schema-v1.sqlite` with Python 3.11 or later.
2. Place the database and `schema-v1.json` in the benchmark app's Documents directory before launch.
3. Retrieve `Documents/schema-results` after the test. The first launch checks that a direct open refuses v1, then runs the startup upgrade. Each launch checks the stored module digest and root size, the library revision and the preset list. The second launch also checks that the upgrade was skipped and the SQLite schema cookie stayed unchanged. Times start just before the startup upgrade check, excluding fixture preparation, the refusal check and process launch.
