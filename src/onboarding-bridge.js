/**
 * Host side of the web app's setup flow (capability "onboarding-sources").
 *
 * The portal webview sends these over sendToHost (allowlisted in
 * portal-preload.js); replies go back through the webview and are posted to
 * the page with source "donethat-desktop".
 *
 *   desktop:sources-request          -> desktop:sources-state
 *   desktop:sources-set {source, enabled} -> desktop:sources-state
 *   desktop:linux-screenshot-test    -> desktop:linux-screenshot-result {ok, error?}
 *     error: command-not-found | timeout | no-screenshot | not-linux | failed
 *   desktop:start-recording          -> desktop:recording-started {ok, reason?}
 */

const ipcRenderer = window.electronAPI;
const { getCaptureSourceSettings } = require('./settings.js');
const { setCaptureSource } = require('./permissions.js');
const {
  isAuthenticated,
  hasScreenCapturePermission,
  hasWindowsPermission,
  hasMicrophonePermission,
  hasSystemAudioPermission,
  hasLocationPermission,
  getLocationReason,
  isPermissionsReady
} = require('./app-state.js');
const {
  buildSourcesState,
  decideSourcesSet,
  isSourcesSetNoop,
  createSourcesSetLimiter
} = require('./onboarding-sources.js');

const ONBOARDING_BRIDGE_CHANNELS = new Set([
  'desktop:sources-request',
  'desktop:sources-set',
  'desktop:linux-screenshot-test',
  'desktop:start-recording'
]);
const SOURCES_STATE_PUSH_DELAY_MS = 250;
// What the page may learn about a failed screenshot test (main logs the detail).
const SCREENSHOT_TEST_ERRORS = new Set(['command-not-found', 'timeout', 'no-screenshot', 'not-linux', 'failed']);
const sourcesSetLimiter = createSourcesSetLimiter();

// Once the page has asked for the sources, permission and toggle changes made
// anywhere (System Settings, the Setup panel) are pushed to it as they land.
let pushSourcesState = null;
let pushTimer = null;
let captureStateListenerAdded = false;

async function readOsPermissionStatus() {
  try {
    const status = await ipcRenderer.invoke('onboarding:os-permission-status');
    return status && typeof status === 'object' ? status : {};
  } catch (_) {
    return {};
  }
}

async function currentSourcesState() {
  const { inputData, managedLocks, locationFeatureEnabled } = getCaptureSourceSettings();
  return buildSourcesState({
    platform: window.electronAPI.platform,
    wayland: !!window.electronAPI.isWayland,
    inputData,
    managedLocks,
    locationFeatureEnabled,
    permissions: {
      screen: hasScreenCapturePermission(),
      windows: hasWindowsPermission(),
      audio: hasMicrophonePermission(),
      systemAudio: hasSystemAudioPermission(),
      location: hasLocationPermission()
    },
    permissionsReady: isPermissionsReady(),
    locationReason: getLocationReason(),
    osStatus: await readOsPermissionStatus()
  });
}

async function sendSourcesState(send, error = null) {
  const state = await currentSourcesState();
  send('desktop:sources-state', error ? { ...state, error } : state);
}

function startPushingSourcesState(send) {
  pushSourcesState = send;
  if (captureStateListenerAdded) return;
  captureStateListenerAdded = true;
  document.addEventListener('capture-state-updated', () => {
    if (!pushSourcesState) return;
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (pushSourcesState) sendSourcesState(pushSourcesState).catch(() => {});
    }, SOURCES_STATE_PUSH_DELAY_MS);
  });
}

/** The portal webview went away; stop pushing to it. */
function stopPushingSourcesState() {
  pushSourcesState = null;
  if (pushTimer) {
    clearTimeout(pushTimer);
    pushTimer = null;
  }
}

async function handleSourcesSet(payload, send) {
  if (!isAuthenticated()) {
    await sendSourcesState(send, 'not-logged-in');
    return;
  }
  const { inputData, managedLocks, locationFeatureEnabled } = getCaptureSourceSettings();
  const decision = decideSourcesSet(payload, {
    platform: window.electronAPI.platform,
    wayland: !!window.electronAPI.isWayland,
    inputData,
    managedLocks,
    locationFeatureEnabled
  });
  if (!decision.ok) {
    await sendSourcesState(send, decision.error);
    return;
  }

  // Nothing to change: answer with the state, without prompting or saving.
  const current = await currentSourcesState();
  if (isSourcesSetNoop(decision, current)) {
    send('desktop:sources-state', current);
    return;
  }
  if (!sourcesSetLimiter.tryBegin(decision.source)) {
    send('desktop:sources-state', { ...current, error: 'too-soon' });
    return;
  }
  let applied = false;
  try {
    applied = await setCaptureSource(decision.source, decision.enabled);
  } finally {
    sourcesSetLimiter.end(decision.source);
  }
  await sendSourcesState(send, applied ? null : 'not-applied');
}

async function handleLinuxScreenshotTest(send) {
  if (window.electronAPI.platform !== 'linux') {
    send('desktop:linux-screenshot-result', { ok: false, error: 'not-linux' });
    return;
  }
  let result = null;
  try {
    result = await ipcRenderer.invoke('linux-screenshot:test-saved');
  } catch (_) {}
  if (result && result.success === true) {
    send('desktop:linux-screenshot-result', { ok: true });
    return;
  }
  const error = SCREENSHOT_TEST_ERRORS.has(result?.error) ? result.error : 'failed';
  send('desktop:linux-screenshot-result', { ok: false, error });
}

async function handleStartRecording(send) {
  if (!isAuthenticated()) {
    send('desktop:recording-started', { ok: false, reason: 'not-logged-in' });
    return;
  }
  let result = null;
  try {
    result = await ipcRenderer.invoke('onboarding:start-recording');
  } catch (_) {}
  if (result && result.ok === true) {
    send('desktop:recording-started', { ok: true });
    return;
  }
  const reason = typeof result?.reason === 'string' ? result.reason : 'unknown';
  send('desktop:recording-started', { ok: false, reason });
}

function isOnboardingBridgeChannel(channel) {
  return ONBOARDING_BRIDGE_CHANNELS.has(channel);
}

/**
 * @param {string} channel  one of ONBOARDING_BRIDGE_CHANNELS
 * @param {unknown[]} args  the webview message's arguments
 * @param {(channel: string, payload: object) => void} send  replies to the webview
 */
async function handleOnboardingBridgeMessage(channel, args, send) {
  const payload = Array.isArray(args) ? args[0] : undefined;
  try {
    if (channel === 'desktop:sources-request') {
      startPushingSourcesState(send);
      await sendSourcesState(send);
    } else if (channel === 'desktop:sources-set') {
      startPushingSourcesState(send);
      await handleSourcesSet(payload, send);
    } else if (channel === 'desktop:linux-screenshot-test') {
      await handleLinuxScreenshotTest(send);
    } else if (channel === 'desktop:start-recording') {
      await handleStartRecording(send);
    }
  } catch (error) {
    console.error(`[onboarding] ${channel} failed:`, error);
  }
}

module.exports = {
  isOnboardingBridgeChannel,
  handleOnboardingBridgeMessage,
  stopPushingSourcesState
};
