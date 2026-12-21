# Release Integrity

This document explains how DoneThat Desktop maps published binaries back to source and what integrity checks exist in the release flow.

## Source-To-Binary Mapping

- The canonical source repository is `donethatai/donethat-electron`.
- Published binaries and update assets are uploaded to `donethatai/donethat-releases`. Each release job gets a one-hour token from the organization's release GitHub App, limited to Contents on that repository. No personal access token is used.
- Release uploads run `npm run release:prepare` before `electron-builder --publish always`.
- `release:prepare` runs `scripts/ensure-release-tag.js`, which:
  - reads the version from `package.json`
  - resolves the expected tag name as `v<version>`
  - verifies that the tag points at `HEAD`, or creates it if missing
  - pushes the tag to `origin` before the upload continues

This means the release version and the source tag are locked together by the release automation.

## Release Workflow Guardrails

- The GitHub Actions release workflow runs only from the `main` branch.
- Its signing and publish secrets live in the `release` environment, which only `main` can use, so a workflow on another branch cannot read them.
- The workflow checks out the full git history so tags can be validated and pushed.
- GitHub Actions configures a dedicated bot identity for release tagging.
- Platform upload commands all run through the same tag-guarded release flow.

## Signing And Verification

### macOS

- macOS release builds use Apple signing credentials provided through GitHub Actions secrets.
- Electron Builder runs the `afterSign` hook in `scripts/notarize.js`.
- The notarization step uses App Store Connect API credentials when available, with Apple ID credentials as a fallback.
- The workflow sets `ENFORCE_NOTARIZATION=true`, so a failed notarization fails the macOS build instead of publishing an app Gatekeeper blocks on fresh downloads.
- `patches/app-builder-lib+26.15.3.patch` works around [electron-builder#10066](https://github.com/electron-userland/electron-builder/issues/10066): 26.15.3 passes the `.p12` password to `security set-key-partition-list` instead of the temporary keychain password, which fails on macOS 26 Intel (`macos-26-large`) with `SecKeychainUnlock`. Remove the patch, `patch-package`, and its `postinstall` hook once [electron-builder#10101](https://github.com/electron-userland/electron-builder/pull/10101) is in a published release and we upgrade to it.

### Windows

- Windows release builds use Azure Trusted Signing (Artifact Signing).
- The workflow authenticates to Azure via OIDC federated identity (`azure/login@v2`) and provisions the Trusted Signing dlib plus a `metadata.json` pointing at the `DoneThat / Letss` certificate profile in West Europe.
- Electron Builder signs the app executable plus every `.dll` and `.node` file in the app, including native modules in `app.asar.unpacked` (`win.signExts`). The arm64 workflow step signs the same file types in the unpacked app. `scripts/azure-sign-windows.js` skips files without a Windows PE header, such as the macOS native modules some packages ship for every OS.
- `scripts/azure-sign-windows.js` signs the produced artifact with `signtool sign /dlib /dmdf` against `http://timestamp.acs.microsoft.com` and immediately verifies it with `signtool verify /pa /v`.
- Windows arm64 native code is compiled on the `windows-11-arm` runner through an unsigned NSIS build, which also prepares installer resources in `release/win-arm64-unpacked`. The unpacked app is then signed and packaged on a `windows-latest` x64 runner because Azure Trusted Signing currently ships an x64 dlib, not an ARM64-native dlib.
- Windows arm64 release update metadata is generated after the unpacked app has been signed, so published hashes describe the final signed artifacts.

#### Electron Builder NSIS archive filter

- Windows NSIS release scripts set `ELECTRON_BUILDER_7Z_FILTER=BCJ`.
- `electron-builder` 26.15.x can otherwise pack NSIS app payloads with 7-Zip branch filters that the install-time `Nsis7z` extractor cannot decode, causing installed apps to miss `DoneThat.exe` and native binaries. See upstream issue [electron-builder#9983](https://github.com/electron-userland/electron-builder/issues/9983).
- Upstream fix [electron-builder#9988](https://github.com/electron-userland/electron-builder/pull/9988) has merged, but the fix was not yet published to the npm `electron-builder` package when this workaround was added.
- Revisit the workaround once a published `electron-builder` release includes that fix. Do not remove `ELECTRON_BUILDER_7Z_FILTER=BCJ` until Windows NSIS installers are confirmed to avoid `BCJ2`/`ARM64` app-package filters.

### Linux

- Linux AppImage builds are produced by the same release workflow.
- No separate Linux signing flow is configured in this repository today.

## Workflow Dependencies

- Every GitHub Action in `.github/workflows/` is pinned to a full commit SHA, with the release tag noted in a comment.

## Checksums And Update Metadata

- Electron Builder is configured with `generateUpdatesFilesForAllChannels: true`.
- Published updater metadata generated by Electron Builder includes SHA-512 hashes for updater assets.
- Those update files are part of the release output and should be published alongside the binary artifacts in `donethatai/donethat-releases`.
- This repository documents integrity hashes through Electron Builder updater metadata rather than through separate standalone checksum files.

## How To Verify A Release

1. Confirm the app version in the published binary matches the git tag `v<version>` in `donethatai/donethat-electron`.
2. Confirm that tag points at the source commit intended for release.
3. Review the corresponding release assets in `donethatai/donethat-releases`.
4. Verify platform signatures where applicable:
   - macOS: use standard `codesign` and `spctl` checks
   - Windows: use `signtool verify /pa /v` or Windows Authenticode inspection tools
5. Compare updater metadata hashes against the published updater assets when validating auto-update artifacts.

## Reproducibility Notes

- The release flow is documented and constrained, but this repository does not claim bit-for-bit reproducible builds.
- For the closest rebuild match, use:
  - Node.js `22`
  - the same platform target as the published artifact
  - the same `build:*` or `upload:*` script family from `package.json`
  - the same signing/notarization credentials where applicable
