# Changelog

## Unreleased

- Make masking stricter: a cycle goes without screenshots when a mask cannot be drawn or your masking rules cannot be read (DoneThat then tells you why), rules are stored encrypted where the computer has a keychain, masking works on Windows and Linux when no window is active, and logs no longer name masked apps.
- Tell the user "Can't reach DoneThat" when three capture uploads in a row fail on the network or a server error (VPN, firewall, offline), instead of silently recording nothing.
- Reset password reads "Sending…" and can't be clicked again while the email goes out (2.6.4).
- Settings: Nearby networks is now "Your location (office vs remote)".
- Reset password sits on the password step only, next to Back (was "Use a different email"), and sends the link straight to the address entered, with one line saying so; the separate reset screen is gone (2.6.3).
- Start recording a new account when setup's "What DoneThat records" step is done instead of at the end of setup, with one capture 3 seconds later that shows the next screen (2.6.2). A sign-out, another account or a pause in those 3 seconds cancels it, and Finish does not capture again.
- Hold recording for an account that just signed in until its settings have loaded (at most 90 seconds, then it records as usual), so a new account on a computer that already allows screen recording no longer records its setup screens.
- Start recording as soon as screen recording is allowed from setup, without waiting for the next check.
- Keep each account's data to itself when several people use DoneThat on one computer: after a sign-out the next account no longer gets the previous one's last screenshots, queued uploads or capture telemetry, prompt settings, own LLM keys, endpoint, model or on-device model choice, work days and hours, last summary, save-to-folder setting, Don conversation, Finish Day comment and custom tasks, or pending work tool and Log time requests. Settings your organization set are put back when it stops managing them.
- Clear the web app's sign-in and stored data in the app on sign-out.
- Sign the app out when Firebase ends the session by itself (account deleted or disabled elsewhere, sign-in revoked), so it stops recording for that account.
- Say "Your account was deleted." after deleting your account in the app, instead of only showing the sign-in screen.
- Hide a password shown with the eye button again after sign-out.
- Save the app version to every account that signs in on this computer, not only the first one.
- Signing out (or deleting the account, or a session ending) empties the sign-in, sign-up, reset and two-factor fields and goes back to the email step (2.6.1). After a sign-in that needed a second factor, the last email and password stayed typed in.
- Sign in starts with the email (2.6.0): Continue asks the backend (accountSignInMethod) what the address signs in with, then asks for the password, points to Sign in with Google, or goes to creating the account with that address. A wrong password says so under the form instead of a "Sign In Error" banner. If the backend cannot say (offline, an older backend), the password is asked for as before, and "no account or wrong password" shows under the form with a Create an account button. Leaving an auth screen clears its error and keeps the email.
- Make the text on amber buttons dark, as in the web app (text-on-brand instead of white).
- Setup needs the screen and active applications on every system (no longer only the screen on macOS), except where they cannot be had: set by the organization, blocked by the computer's policy, or active applications on Wayland. The sources state also says while the startup permission checks are still running.
- Stop asking for the macOS Accessibility permission: active applications and window titles need Screen Recording only, so setup asks for that one permission, the Active applications toggle asks for Screen Recording, and its state follows that grant, also when it changes while the app runs. Anyone who left Active applications on with Screen Recording allowed but Accessibility never granted now starts recording active applications and window titles, as the toggle says; app exclusions now also apply to them on the cloud path. OCR works as before.
- Send the confirm-your-email and reset-password emails in DoneThat's own email style, through the backend, with links to DoneThat's own confirmation page instead of Firebase's. If the backend cannot send, Firebase's email goes out as before.
- Open the macOS permission prompt or System Settings as soon as a recording source is switched on, instead of after the setting has been saved to the server; switching on a source that is already on but not allowed no longer saves anything.
- Stop covering the screen with a spinner when the app saves its own version or timezone (on sign-in, including on the email confirmation screen); only changes you make show it.
- Hide "Capture is limited" while setup holds recording: setup asks for those permissions itself.
- Keep the address on the email confirmation screen whole on its own line instead of splitting it mid-word.
- Fix captures being lost when an upload fails on a brief network dropout: the cycle is resent in the background for up to 30 minutes instead of leaving a gap, and the log now names the error (ETIMEDOUT, ECONNREFUSED...).
- Use post-quantum key exchange (X25519MLKEM768) for the app's own uploads and API calls (screenshots, summaries, your own LLM), not just its windows, wherever the server supports it.
- Fix the main window disappearing on macOS whenever Don pops up with a message or closes.
- Finish connecting a work tool (ClickUp, Jira...) in the app instead of signing in to DoneThat in the browser: the browser hands the connection to the app (donethat://worktool), which confirms it as the signed-in account where you started it. Signing in in the browser remains the fallback.
- Style the email confirmation screen like the other sign-in screens, with one line saying which address to check instead of three; no email notice under the sign-in terms.
- Hold recording for new accounts until setup in the web app is finished (tray: "Finish setup to record"; the top bar hides Pause, Finish Day and Ask Don meanwhile), let the web app's setup flow show and change recording sources, test the Linux screenshot command and start recording with an immediate capture. The hold ends when setup is finished, by itself when the setup window closes, and on sign-out; accounts the server does not mark are never held.
- Keep you signed in while you confirm your email: a new screen waits for the confirmation, continues by itself once it arrives, and lets you resend the email (once a minute) or switch accounts, instead of signing you out after every attempt. The email goes out by itself at most once a day, and not at all if you already confirmed.
- Fix Finish Day leaving recording paused when the review ends without a submit (cancel, close, nothing to summarize, an error): recording pauses while the summary is drafted and reviewed and stays paused after you submit it. If the app quits, crashes or restarts mid-review, recording stays paused for the rest of the day.
- Add an option to turn off the "Workday Ended" notification (notifications.desktopWorkdayEnded in settings; on by default).
- Default work days and hours to every day, all day, matching the backend, so recording no longer pauses on the old Mon-Fri 9-5 default before settings load.
- Block email sign-up while a Google sign-in is still open in the browser, which could create two accounts for the same email; show a clear message when an email already has an account.
- Fix sign-in spinning forever (or Google sign-in returning to a signed-out app) after DoneThat started without internet: sign-in now completes, retries once you're back online, and offers a restart if it still stalls.
- Fix macOS downloads of 2.5.4 and 2.5.5 being blocked with "Apple could not verify DoneThat": the app is notarized again, and a release now fails instead of shipping when notarization fails.
- Stop reading window text through accessibility APIs: "Active applications" is back to app names, window titles and URLs, which fixes window tracking timing out and using a lot of CPU on macOS since 2.5.0.
- Fix Finish day after midnight pausing recording for the whole next day: "pause for today" now ends when your day ends (your Day ends at setting, the end of overnight work hours, or 3 AM) instead of at midnight. The summary title names the day it covers, overnight work hours count toward the day the shift started, and a work-end check that fires late after sleep no longer pauses the next workday.
- Tell the backend which local provider and model are used when fetching the prompt, so it can send a prompt suited to that model; the OpenAI-compatible endpoint and key are never sent.
- Fix the on-device model getting no screen text on Windows: screenshots are converted to PNG before Windows text recognition, which now uses the first of the user's languages that has OCR installed.
- Add a free on-device model (Qwen3.5 2B, downloaded on request) that summarizes captures privately from screen text (OCR) on macOS and Windows.
- Sign the Windows app's native modules and DLLs, not just its executables.
- Pin every GitHub Action in the workflows to a commit SHA, and update re2js to fix a regex denial-of-service issue.
- Restyle the in-app notification banner, capture warning and offline screen to match the web app's design.
- Flag nearby network detection as missing permission when the macOS location prompt was never answered, like the other permissions, instead of silently recording no networks.

## 2.4.11

- Give your own LLM most of the capture interval to respond (4 minutes at the default 5-minute interval, never less than 60 seconds), and notify you when it is too slow three captures in a row instead of dropping them silently.

## 2.4.10

- Tell the web app whether your own LLM is configured, so its Settings card shows "Manage" instead of "Set up" once it is.
- On Linux, when the main window stays blank for 20 seconds, relaunch once with Chromium's network service running in-process and keep that for 30 days.
- Run Linux screenshot commands one at a time without freezing the app while they run.
- Keep in-app notifications visible above the sign-in screens instead of hidden behind them.
- Update Electron to 43.8.7.
- Fix meeting detection recording audio when a macOS system daemon (e.g. Siri's corespeechd after a crash) holds the mic without a bundle ID, and detect Safari calls.

## 2.4.9

- Release uploads use a one-hour GitHub App token limited to the releases repository instead of a personal access token.

## 2.4.8

- Update Electron to 43.8.1 to stop trusting the compromised eMudhra intermediate CA certificates.

## 2.4.7

- Move the Insights shortcut to Cmd/Ctrl+Shift+I and drop the Groups shortcut.
- Rename the tray menu's "Don" entry to "Ask Don".

## 2.4.6

- Rename the "Stats" shortcut and menu entry to "Insights" (still Cmd/Ctrl+Shift+S); it opens Insights.
- A proactive message from Don no longer replaces the chat while you are typing in it or waiting for a reply; it stays in your recent chats.
- The chat's notice row shows the hotkey that opens and closes Don.
- Rename the "Feed" shortcut and menu entry to "Groups" (still Cmd/Ctrl+Shift+F); it opens your groups.
- Every pull request now needs a passing "AI review" check (Codex) before it can be merged.
- The release workflow grants write and Azure sign-in permissions only to the jobs that tag and sign a release, and checkouts no longer keep the GitHub token on disk: only the upload step that pushes the release tag gets it.

## 2.4.5

- Move CI and release builds to Node 24 to fix the Windows ARM64 build on runners with Visual Studio 2026.

## 2.4.4

- Make Google sign-in open the browser faster with visible progress, and let you cancel or reopen a pending sign-in.
- Fix the dashboard showing a blank error page after waking from sleep, and drop the extra loading spinner once the dashboard starts loading.
- Add a "Manage subscription" button to the inactive-subscription banner that opens the subscription settings.
- Show the current status at the top of the tray menu, and open the tray menu once the first time you close the window on macOS and Windows, to show where DoneThat keeps running.

## 2.3.3

- Open System Settings on the first nearby-network denial, matching the other permissions.
- Show the location helper as DoneThat with the app icon in macOS Location Services instead of a blank "wifi-scan" row.

## 2.3.2

- Fix nearby-network permission treating an empty Wi-Fi scan as a denial, and recheck location after returning from System Settings.

## 2.3.1

- Patch electron-builder macOS signing so Intel CI can unlock the temporary keychain (workaround for electron-builder#10066 until PR #10101 ships).

## 2.3.0

- Pause auto-update for 7 days by clicking the Settings version label 7 times, or set `DONETHAT_DISABLE_AUTO_UPDATE=1`.
- Fix a custom LLM endpoint that answers but returns nothing usable failing silently all day: the app now notifies you, and the Test button reports the failure instead of reporting success.
- Move Setup out of the top bar: its sections now open as an overlay straight from the web dashboard's settings (Permissions and App from the nav, App masking and LLM from Privacy), leaving the dashboard loaded underneath.
- Fix capture interval changes made in the web dashboard never reaching the app.
- Fix copy buttons in the embedded web dashboard (such as the MCP server settings) silently copying nothing.
- Fix a burst of recording each day during holidays longer than a week, where the daily pause expired mid-holiday and briefly resumed capture before the state check caught it.
- App masking rules move to your account: edit them in Privacy in the web dashboard and they apply on every computer you sign in on. Rules that only existed on this machine are uploaded once, and the desktop panel keeps the part a browser cannot do — testing them against a live capture.
- Say why App masking is greyed out instead of hiding the reason in a tooltip.
- Drop the Finish button from Setup, and stop repeating a section's name in both the panel header and the card below it.
- Fix macOS never asking for Screen Recording: the permission request now probes even when TCC reports "denied", which is what it reports for an app that was never asked.
- Fix macOS work-location fingerprints not attaching to captures after Location was granted.
- Only collect the router identifier once location access is granted, and stop scanning after it is refused.
- Verify signed macOS helpers at package time instead of shipping a silently broken one.
- Reduce the macOS local-network permission prompt by disabling Chromium Cast discovery and Continuity Camera.
- Upgrade Electron from 41.7.0 to 43.4.1.

## 2.2.12

- Fix a crash dialog ("A JavaScript error occurred in the main process") caused by an unguarded breadcrumbs bug in @sentry/electron 7.14; pin to 7.13 and guard the main-process error handler.
- Harden desktop OAuth callbacks, embedded portal token handoff, and webview navigation.
- Fix Windows updater cache permission failures by checking update metadata without downloading and offering a manual download.
- Build Windows ARM64 release payloads through NSIS packaging before signing so updater resources are present in the installed app.

## 2.2.10

- Sign Windows ARM64 releases by compiling on ARM runners and signing/package-publishing on x64 runners.
- Force the Windows NSIS app archive to use the BCJ 7z filter to avoid the upstream Electron Builder regression that skips executables during install.

## 2.2.6

- Remove experimental context capture settings and disable the focused-screenshot capture path.
- Improve Electron child-process exit reporting in Sentry diagnostics.
- Relaunch on repeated GPU process crashes with hardware acceleration disabled.
- Fix system audio capture request handling when Electron cancels the media request.
- Fix chat overlay visibility on macOS fullscreen Spaces.
- Fix settings loading crash when auth state changes during managed settings sync.
- Sync capture interval from user settings.
- Handle local storage full errors without reporting them as renderer crashes.

## 2.2.5

- Fix macOS pausing with a false "no screen capture permission" message.

## 2.2.4

- Add Sentry Electron error reporting and source-map upload for the main app and chat overlay.
- Pin Electron to 41.7.0 to avoid the Chromium 148 Windows startup crash.

## 2.2.3

- Fix chat overlay reopening collapsed after using the dashboard home button.
- Fix audio capture 400 errors by preserving WebM headers across buffer trims and recorder restarts.
- Fix microphone permission recovery so capture can restart after permission changes without manual reset.
- Add chat screenshot prompt flow improvements.
- Improve workday and work-hour state sync reliability.
- Improve local processing reliability around Gemini quota handling and fallback behavior.
- Reduce audio capture bitrate to lower upload and processing overhead.
- Increase Finish Day callable timeout to 15 minutes to reduce deadline-exceeded failures.
- Add client telemetry for capture-cycle, permission-check, and runtime state diagnostics.
- Fix a dependency vulnerability.

## 2.2.2

- **Embedded dashboard auth bridge:** strengthen Firebase id token handoff into `<webview>` — gate sends on `auth.currentUser` (not app-state `isAuthenticated`), staggered kicks after dashboard navigation (incl. post-login), main-window show, recover, main-process `webview:reload`, and calendar-linked reload; bounded retries from `dom-ready` / `did-finish-load`; debounce-bypass nudges on SPA `did-navigate` / `did-frame-finish-load`.

## 2.2.1

- Harden desktopCapturer-based screen permission probes (non-Linux) with backoff retries and longer timeouts so cold-start timeouts are less likely to block recording or macOS system-audio checks; user-triggered permission checks use a shorter interactive probe so UI actions do not wait as long as background probes.
- Fix dashboard portal lifecycle, recovery, and auth handoff around hide/reopen flows.
- Re-send Firebase id token to the embedded portal on a short bounded schedule after `dom-ready` and on `did-finish-load` (debounce bypass) so slow session restore or missed `postMessage` on Windows is less likely to strand the web dashboard bootstrap.
- Listen for Google OAuth callback on IPv4 and IPv6 loopback so browsers that resolve `localhost` to `[::1]` (common on Windows) still reach the app.
- Switch Windows code signing from DigiCert KeyLocker to Azure Trusted Signing (OIDC). Windows arm64 builds are temporarily unsigned because Azure Trusted Signing does not yet ship an ARM64 dlib.
- Fix silent Linux auto-update failure when the AppImage lives in a non-writable location: detect missing write permissions up front and surface a manual-download notification instead of swallowing the `EACCES` from `electron-updater`.

## 2.1.0

- Switch license SPDX to `GPL-3.0-or-later`.
- Docs updates.
- Fixed windows iframe embedding bug.
- Updated Don animation.
- Aligned design with webapp and website.
- Allow task reassignment in finish day dialog.

## 2.0.2

- Add Finish Day flow with project-based task edits.
- Fix recording state and icon inversion issues.
- Fix overlay drag issues on Windows.
- Fix drop shadow rendering on Windows.
- Align design with frontend and website.
- Update mascot assets.

## 2.0.1

- Fix overlay issues on Windows.
- Fix mascot rendering.

## 2.0.0

- Add GPLv3 license and switch package SPDX to `GPL-3.0-only`.
- Add minimal security, support, and third-party notices docs.
- Correct README development/build docs and OSS boundary statement.
- Update repository metadata to `donethatai/donethat-electron`.
