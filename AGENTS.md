## Purpose

This document explains the DoneThat Desktop app to autonomous coding agents. It covers architecture, runtime flows, IPC, build/run, constraints, pitfalls, and safe extension points.

**Never run git commands** unless the user explicitly asks you to in that message.

**Always propose a brief plan and get the user's approval before making code changes.** Do not start implementation or edit files until the user explicitly agrees to the plan.

## Tech Stack

- Electron (main + renderer)
- Firebase Auth/Functions (region `europe-west1`)
- `electron-store` for local config/state; `electron-log` for logging
- Audio transcription via cloud (captureScreenshot) or optional local API (OpenAI Whisper format)
- Packaging via `electron-builder`

### Firebase Module Resolution

- Uses Firebase v12+ with webpack aliases for browser versions
- Webpack aliases: `@firebase/auth` → `node_modules/@firebase/auth/dist/esm/index.js`
- Webpack aliases: `@firebase/app` → `node_modules/@firebase/app/dist/esm/index.esm.js`
- Import syntax: use `firebase/` imports in code, webpack resolves to browser versions

## High-Level Architecture

- Main process: orchestrates capture, state, permissions, tray/menu, auto-updates, overlay creation. Entry: `main.js`.
- Renderer process: app UI (`src/index.html`) and chat overlay (`src/chat.html`).
- Capture modules (main): `src-main/*` implement screenshots, windows, and audio.
- State/policy (main): `src-main/main-state.js` centralizes auth token, pause/work hours, permissions, and secure settings.

### Key Modules

- `main.js`: window/tray/menu setup, hotkey registration, updater, IPC wiring, overlay lifecycle.
- `src-main/capture.js`: capture scheduler, collects enabled inputs, routes to local processing when a local LLM is configured (local-only — no cloud fallback on failure), otherwise uploads to the cloud function.
- `src-main/captureScreenshots.js`: screenshots capture/processing.
- `src-main/captureWindows.js`: active window timeline + permissions.
- `src-main/appExclusionMasking.js`: covers masked apps in screenshots; a mask that cannot be drawn drops the cycle's screenshots.
- `src-main/maskingRules.js`: reads and writes the masking rules, encrypted with `safeStorage` (readable without a keychain). Rules that cannot be read are an error, never "none"; don't read `appExclusions` from the store directly.
- `src-main/captureAudio.js`: rolling audio capture (chunks sent as multimodal input to LLM).
- `src-main/processLocal.js`: local summarization path (if available).
- `src-main/localModel/`: on-device model (provider `bundled`): pinned model info, verified download/delete (`modelManager.js`), node-llama-cpp in a `utilityProcess` (`client.js`/`worker.js`), Sentry filter for its crash dumps.
- `src-main/ocrScreenshots.js`: OCR of masked screenshots for the on-device model.
- `src-main/main-state.js`: work scheduling, pause/resume, permissions, encrypted settings, auth token SOT.
- Renderer: `src/index.html/js`, `src/chat.html/js`, `src/firebase.js`.

## Runtime Flows (What Happens When)

### App Startup
1. `main.js` enforces single instance, sets logging levels, registers handlers.
2. `createWindow()` loads `src/index.html` (kept hidden initially), then initializes permissions and capture via `initCapture()`.
3. App menu and tray are created; auto-start and updater hooks are configured.

### Auth
- Renderer performs Firebase auth (`src/firebase.js`).
- Main tracks token via `main-state` (IPC events: `login`, `logout`, `token-refreshed`).
- Deep-link `donethat://?token=...` is delivered from main to renderer.

### Capture Cycle
1. Interval configured in `main.js` with `setCaptureInterval(minutes)` (default 5). Token is fetched inside each cycle.
2. On each cycle (`src-main/capture.js`):
   - Collect audio transcript, window timeline into compact activity.
   - If a local LLM is configured, process locally (`processLocal`) with current + previous screenshots; otherwise POST to Cloud Function `captureScreenshot` with `Authorization: Bearer <idToken>`. A local failure does not fall back to the cloud; the cycle is lost and the user is notified. A cloud upload that fails on the network, a 5xx/429 or an expired token is kept in memory and resent in the background (`src-main/uploadRetry.js`: backoff from 30 s, at most 3 cycles for 30 minutes, dropped if another account signs in); the cycle never waits on it. Three such cycle uploads in a row (auth failures excluded) send one `request-notification` (`upload-failing`, at most once per 6 hours); the streak resets on the next successful upload, a 4xx reply or sign-out.
3. Errors/permission issues flag runtime issues per failing module and notify renderer; auth/token expiry is signaled back for refresh.

### Overlay Chat Flow
- Global hotkey toggles overlay (`Cmd/Ctrl+Shift+D` by default; configurable via `hotkey:set` and persisted in `electron-store`).
- Overlay position is persisted (`overlayPosition`) and restored per display; overlay shows only when authenticated and having valid access.
- Renderer `src/chat.js` can request screenshots via IPC; messages are routed through main.
- Main proxies message processing and pushes updates back to overlay (`chat:*` channels).

### Updates
- `electron-updater` with per-OS strategies: silent install on macOS and Windows after download; Linux uses an in-app notification and explicit install action.
- Autostart is configured per-OS on first ready, including Linux via a managed autostart desktop entry.
- A daily auth check at 10:00 prompts login if unauthenticated.

## IPC Contract (non-exhaustive)

- Renderer → Main: `chat:send-message`, `overlay:*` (`overlay:toggle`, `overlay:show`, `overlay:hide`, `overlay:open-main`, `overlay:resize`, `overlay:get-state`), `requestMicrophonePermission`, `requestLocationPermission`, `updateInputDataSettings`, `updateLocationFeatureEnabled`, `login`, `logout`, `token-refreshed`, `inapp:notify`, `hotkey:set`, `hotkey:get`, `focus-app-window`, `checkScreenCapturePermission`, `theme:set`, `updateDesktopWorkdayEnded` (boolean, `notifications.desktopWorkdayEnded`; false hides the "Workday Ended" notification), `pauseUntilTomorrow` (Finish day sends `{ source: 'finish-day' }` on click; main pauses until the day ends and keeps an in-memory hold, leaving alone a pause that already lasts that long and extending a shorter one; `summarySubmitted` keeps the pause, or pauses until the day ends if it was undone or cut short, but only while the draft's `lastSummaryPeriodEnd` is still in the current logical day (a missing one never pauses; the dashboard sends nothing for a submit that completes after its run ended, e.g. sign-out); `finishDay:restorePause`, sent on every exit without a submit and with `{ source: 'dashboard-init' }` when the dashboard loads, undoes it only if it is still the pause Finish day set, putting back a shorter pause from before the click if it has not run out; the dashboard drops a draft whose run already ended, and while a submit is being saved Cancel/Close do nothing and Setup opening leaves the run to the submit; `logout` and the next app start (quit, crash, update) find no hold, so the saved pause lasts until the day ends), `localModel:*` invokes (`localModel:get-status`, `localModel:delete`, `localModel:set-enabled` with `{ enabled }`; enabling without a downloaded model starts the download and turns on once it is verified, disabling cancels it), `test-local-processing`.
- Portal webview → Host (`sendToHost`, allowlisted in `src/portal-preload.js`): `theme:set` carries the portal's light/dark preference (`system`/`light`/`dark`, advertised as the `theme-sync` capability). `src/index.js` relays it to main, where `src-main/theme.js` sets `nativeTheme.themeSource` and stores it; `prefers-color-scheme` in every renderer, the webview included, follows. Host UI colours come from the `--dt-color-*` tokens in `src/styles.css`, whose dark values mirror the webapp's `darkColors`.
- Portal webview → Host, setup flow (capability `onboarding-sources`, handled in `src/onboarding-bridge.js`): `desktop:sources-request`, `desktop:sources-set` `{ source, enabled }` (reply `desktop:sources-state`, pushed again on later permission/toggle changes), `desktop:linux-screenshot-test` (reply `desktop:linux-screenshot-result` `{ ok, error? }`, `error` one of `command-not-found`, `timeout`, `no-screenshot`, `not-linux`, `failed`; never the command's own error text), `desktop:start-recording` (reply `desktop:recording-started` `{ ok, reason? }`). All four are routed only while `isTrustedPortalView(view)`. A `desktop:sources-set` that changes nothing is answered without running the toggle, and one whose Setup panel toggle is disabled (`isCaptureToggleDisabled` in `src/permissions.js`) is refused. Renderer → Main invokes behind them: `onboarding:start-recording` (sent once the privacy step has an outcome and again at Finish; acts only when the account is held now, including while its first settings are pending, or was held this session: releases the hold and runs `captureNow()` 3 seconds later, so the capture shows the next screen, once per account session and only if the same uid is still signed in and nothing blocks recording by then; reply `{ ok: true, captureStarted, captureDelayMs }` or `{ ok: false, reason }`; any other account gets `{ ok: true }` and nothing changes), `onboarding:os-permission-status` (passive macOS reads `{ screen, screenAsked, microphone }`, all null/false elsewhere; `screenAsked` is the `macScreenPermissionAsked` store marker set when the interactive screen check runs, since macOS reads "denied" for an app never asked), `linux-screenshot:test-saved` (tests the saved Linux screenshot command, one run at a time; `{ success, error? }` with the categories above, detail only in the local log).
- Onboarding hold (`src-main/onboardingHold.js`, state in `main-state.js`): Renderer → Main `updateOnboardingHold` `{ hold, until, uid, requestedAt }` forwards `settings.onboarding.holdRecording` and `holdRecordingUntil` from every settings snapshot; only `true` holds, and a held account does not record. It ends on a snapshot saying false, on `onboarding:start-recording` (sticks for that account until logout or account change, whatever later snapshots say), when `holdRecordingUntil` passes on this machine's clock (timer, re-checked on resume/unlock; also sticks), on logout, and when the signed-in uid changes (read from the token on `login`/`token-refreshed`). The held account is stored as one record (`onboardingHold` `{ uid, until }`, written only while an account is held; the per-uid `onboardingHoldByUid` map of earlier unreleased builds is deleted at start), so it starts held on the next launch, even offline. Any other account that signs in is pending: held until the first settings snapshot for its uid arrives, at most `PENDING_HOLD_MS` (90 s), then it records as usual; pending is never stored, the tray says "Loading settings" and the top bar and Don are not told (`isOnboardingHoldShown`). Separate from pause. Every change of the hold is noticed in one place, `syncOnboardingHold` in `main-state.js`, which tells `main.js` (`onOnboardingHoldChange`: top bar, closes Don) and re-checks recording (tray, menus). While held: tray status "Finish setup to start recording"; the top bar hides the recording control, Finish Day and Ask Don (Main → Renderer `onboarding:hold-state` boolean, invoke `onboarding:get-hold-state`; `src/index.js`); tray and app-menu pause/resume, tray Ask Don and Help > Open Don are disabled, and Don does not open by any route (one check in `showOverlayOnCurrentSpace`; hiding still works); the macOS background screen-permission probe on the state-validation heartbeat waits (`maybeScheduleHeartbeatPermissionSample` in `main.js`), and keeps waiting for the rest of a session in which the account was held, since the sources step after the privacy step asks for it.
- Account isolation on one computer: on `logout` (main.js and main-state.js) the previous account's capture state is dropped (upload retries, previous screenshots, which are also keyed by uid, completed cycle telemetry), the web app's origin storage and the partition's cookies are cleared, work days and hours go back to the defaults, the last summary and the save-capture-data flag and folder are forgotten, and organization-managed values (LLM key, OpenAI-compatible endpoint and model via `openaiCompatibleManagedFields`, save capture data via `saveCaptureDataManagedFields`) are reverted. Own LLM settings (Gemini key, OpenAI-compatible config, `localProcessing.bundled`) belong to `localProcessingOwnerUid`: another uid signing in gets them deleted (downloaded model files stay); settings from before owners were recorded go to the first account that signs in. Per computer on purpose: OS permissions, theme, hotkeys, GPU/network mitigations, the Linux screenshot command, autostart, auto-update, model files, the telemetry opt-out and app exclusions.
- Main → Renderer: `inapp:notify`, `screenCapturePermission`, `windowsPermission`, `locationPermission`, `overlay:state`, `chat:receive-messages`, `hotkey:updated`, `chat:message-update`, `chat:reset-state`, `webview:reload`, `router:open-link`, `firebase-custom-token`, `refresh-token`, `auth-error`, `localModel:status` (on-device model status object).

## Build/Run

- Dev: `npm run dev` (builds CSS + webpack, launches Electron). For Linux sandbox issues use `dev:linux`.
- Package: `npm run build` or platform-specific scripts in `package.json`.
- Release uploads use GitHub provider; set `GH_TOKEN`.

## Configuration & Permissions

- Workdays/hours and pause state persisted in `electron-store`.
- Screen capture permission checks are surfaced to renderer; Windows (active apps) permission handled similarly.
- Audio/windows are opt-in toggles; failures surface runtime issues without changing user toggle settings.

### Terminology Conventions

- Use `microphone` when referring to microphone permission/state/UI actions.
- Use `systemAudio` when referring to system audio permission/state/UI actions.
- Use `audio` only as a high-level settings bucket that includes both microphone and system audio controls.

## Privacy & Security

- Uploads send compact activity; screenshots optimized; least-necessary data shipped.
- Auth via Firebase ID token; token expiry detected and relayed.
- Gemini API key stored encrypted via `src-main/encryption.js`; getters in `main-state`.

## Changelog

- Only add `CHANGELOG.md` entries for significant changes the user or a maintainer would care about (notable features, fixes, behavior or workflow changes, security/release-infra changes, breaking changes).
- Skip the changelog for internal-only refactors, comment/typo fixes, dependency bumps without behavior change, log tweaks, micro-optimizations, and similar noise.
- Add entries under `## Unreleased`. When a version ships, the maintainer moves entries under a version heading.
- Keep entries concise: one line per change, imperative mood (e.g. "Add …", "Fix …", "Update …").
- Consolidate when multiple changes describe the same user-visible outcome — prefer one combined line over several near-duplicates, and update an existing `## Unreleased` line in place rather than appending a redundant follow-up.
- Group by category if there are many entries: Features, Fixes, Docs, Internal.

## Communication Style

- Keep non-code responses terse by default.
- Lead with the answer or conclusion.
- Default to one short paragraph or 3-5 short bullets.
- Do not give long explanations unless explicitly asked.
- Keep review responses focused on findings, not recap.
- Keep non-code responses under 8 lines unless the user asks for more detail.

## Dependency Docs

- When changing production dependencies in `package.json` or `package-lock.json`, also refresh `docs/THIRD_PARTY_NOTICES.md`.
- Refresh it by running `npx license-checker --production --summary`, then update the license counts and notable non-MIT/Apache/BSD entries in `docs/THIRD_PARTY_NOTICES.md` to match the current output.
- If dependency changes do not affect production licenses, note that in the final response after checking.

## Coding Conventions & Constraints

- Keep code readable (descriptive names, early returns, minimal nesting). Avoid comments for trivial logic.
- Match existing formatting; do not reformat unrelated code.
- Prefer small, well-named helpers. Avoid broad try/catch; handle specific cases.
- Renderer/main boundary: use explicit IPC channels defined close to where they’re handled.
- When editing capture cadence or permissions, also update renderer state handlers (`src/permissions.js`, `src/dashboard.js`, `src/settings.js`).

## Common Pitfalls

- Don’t show overlay if user is unauthenticated or lacks valid access (check `main-state`).
- Deep-link auth can suppress webview reloads briefly; keep that suppression intact.
- Capture cycle must fetch the current token inside the cycle; don’t cache it outside.
- Windows tracking retries are bounded; don’t block the whole cycle on failures.

## How to Extend Safely

- New capture input: add agent under `src-main`, gate behind a user toggle, wire into `collectInputData()` and error handling in `capture.js`.
- New IPC: define handler near its usage, keep payloads minimal, document channel name.
- New settings: store via `electron-store` with `safeStoreOperation`; validate inputs.

## Directory Map

- Main process: `main.js`, `src-main/*`
- Renderer: `src/*` (`index.html/js`, `chat.html/js`)
- Build: `webpack.config.js`, `postcss.config.cjs`, `resources/*`, `release/*`
- Scripts: `scripts/*`
- Config: `package.json`, `firebase-config.js`

## Nuances & Operational Notes

- Hotkey: configurable suffix via `hotkey:set`; label and accelerator update menus and tray.
- Overlay: position persisted per display; shown only when authenticated and with valid access.
- Autostart: set on macOS/Windows at app ready; not supported on Linux.
- Daily auth check: at 10:00 local time, opens app and prompts if logged out.

## Code Review Rules

Codex reviews every pull request. Treat these as P1 or higher:

- A vulnerability in any OWASP Top 10 class in the changed code (for example broken access control, injection, SSRF, unsafe configuration), or a new or changed workflow file that could expose CI secrets or run untrusted code.
- Screenshots or audio written to disk outside the opt-in capture dump (`src-main/captureDump.js`), logged, or kept or uploaded beyond what the current capture cycle needs. One exception: a cycle whose cloud upload failed is kept in memory by `src-main/uploadRetry.js` (at most 3 cycles, 30 minutes, same account) and resent unchanged; widening those bounds or persisting the queue is still P1.
- Capture data (screenshots, audio, window titles, Wi-Fi names) sent to a host not listed in `docs/DATA_FLOW.md`, raw captures sent to DoneThat on the local-processing path, or Sentry `attachScreenshot` / `sendDefaultPii` turned on.
- A secret, key, token or password in the code, a log line or a committed `.env`. The Firebase web config in `firebase-config.js` (see `SECURITY.md`) and the Sentry DSN are public client identifiers, not secrets.
- API keys, auth tokens or other sensitive settings stored in `electron-store` without `encryptData` (`src-main/encryption.js`, Electron `safeStorage`).
- Broader OS access: new entitlements in `resources/entitlements.mac.plist` or usage descriptions in `build.mac.extendInfo`, new prompts for screen, microphone, system audio, accessibility or location, a raised Windows `requestedExecutionLevel`, a capture input not gated by a user toggle, or weaker Electron hardening (`nodeIntegration`, `contextIsolation`, `sandbox`, `webSecurity`).
- Any change to signing, notarization, release or auto-update: `.github/workflows/build.yml`, `scripts/notarize.js`, `scripts/azure-sign-windows.js`, `scripts/ensure-release-tag.js`, `patches/`, the `build` block in `package.json`, `dev-app-update.yml`, or `autoUpdater` settings in `main.js`. Check `docs/RELEASE_INTEGRITY.md` still matches.
- Unpinned dependencies: `package.json` changed without `package-lock.json`, `electron` or `electron-builder` moved off an exact version (`patches/` targets electron-builder 26.15.3), or an added or bumped GitHub Action not pinned to a commit SHA.
- The pull request description leaves out what changed, how it was tested, or the risk.
