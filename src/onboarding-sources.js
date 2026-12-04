/**
 * Recording sources for the web app's setup flow ("desktop:sources-state").
 *
 * Pure: everything it needs is passed in, so the shape the web app builds to is
 * testable without a window. The values come from the same state the Setup
 * panel shows (toggles, organization locks, permission state).
 */

const SOURCE_NAMES = ['screen', 'windows', 'audio', 'systemAudio', 'location'];
const PLATFORMS = ['darwin', 'win32', 'linux'];
const OS_PERMISSION_STATES = new Set(['granted', 'denied', 'not-determined', 'restricted']);

function isSourceName(value) {
  return typeof value === 'string' && SOURCE_NAMES.includes(value);
}

function normalizePlatform(platform) {
  return PLATFORMS.includes(platform) ? platform : 'linux';
}

// macOS media access status (systemPreferences.getMediaAccessStatus).
function fromOsStatus(status) {
  return OS_PERMISSION_STATES.has(status) ? status : null;
}

// macOS Screen Recording: CGPreflightScreenCaptureAccess reads "denied" for an
// app that was never asked too, so "denied" only counts once this machine has
// raised the ask (`screenAsked`, recorded by main).
function macScreenStatus(ctx) {
  const os = fromOsStatus(ctx.osStatus.screen);
  if (os === 'denied' && ctx.osStatus.screenAsked !== true) return 'not-determined';
  return os;
}

function screenPermission(ctx) {
  if (ctx.permissions.screen) return 'granted';
  if (ctx.platform === 'darwin') {
    const os = macScreenStatus(ctx);
    // TCC says granted but our probe has not confirmed it yet: still to check.
    if (os && os !== 'granted') return os;
    return 'not-determined';
  }
  // Windows and Linux: the app's own screen check (on Windows, a failed one is
  // fixed under Settings > Privacy > Screenshot access).
  return ctx.permissionsReady ? 'denied' : 'not-determined';
}

function windowsPermission(ctx) {
  if (ctx.platform === 'win32') return 'not-needed';
  if (ctx.platform === 'linux' && ctx.wayland) return 'unavailable';
  // macOS: window titles need Screen Recording only (no Accessibility), so
  // active applications are allowed exactly when the screen is.
  if (ctx.platform === 'darwin') return screenPermission(ctx);
  if (ctx.permissions.windows) return 'granted';
  return ctx.permissionsReady ? 'denied' : 'not-determined';
}

// Only macOS has a microphone status to read without asking. Windows and Linux
// go by the app's own check (getUserMedia in captureAudio.js).
function microphonePermission(ctx) {
  if (ctx.platform === 'darwin') {
    const os = fromOsStatus(ctx.osStatus.microphone);
    if (os) return os;
  }
  return ctx.permissions.audio ? 'granted' : 'not-determined';
}

function systemAudioPermission(ctx) {
  if (ctx.platform !== 'darwin') return 'not-needed';
  if (ctx.permissions.systemAudio) return 'granted';
  // On macOS meeting audio rides on the screen recording grant.
  const screen = macScreenStatus(ctx);
  if (screen === 'denied' || screen === 'restricted') return screen;
  return 'not-determined';
}

const LOCATION_REASON_PERMISSIONS = {
  denied: 'denied',
  restricted: 'restricted',
  notDetermined: 'not-determined',
  unavailable: 'unavailable',
  noWifi: 'unavailable'
};

function locationPermission(ctx) {
  if (!ctx.locationFeatureEnabled) return 'unavailable';
  // Only macOS gates network names behind Location (src-main/captureNetworks.js).
  if (ctx.platform !== 'darwin') return 'not-needed';
  if (ctx.permissions.location) return 'granted';
  return LOCATION_REASON_PERMISSIONS[ctx.locationReason] || 'not-determined';
}

const PERMISSION_BY_SOURCE = {
  screen: screenPermission,
  windows: windowsPermission,
  audio: microphonePermission,
  systemAudio: systemAudioPermission,
  location: locationPermission
};

function isSourceEnabled(source, ctx) {
  if (source === 'windows' && ctx.platform === 'linux' && ctx.wayland) return false;
  if (source === 'location' && !ctx.locationFeatureEnabled) return false;
  return ctx.inputData[source] === true;
}

/**
 * @param {object} input
 * @param {string} input.platform         process.platform
 * @param {boolean} input.wayland
 * @param {object} input.inputData        the user's toggles (settings.js)
 * @param {object} input.managedLocks     sources the organization forces on or off
 * @param {boolean} input.locationFeatureEnabled server rollout flag
 * @param {object} input.permissions      booleans from app-state.js
 * @param {boolean} input.permissionsReady startup permission checks are done
 * @param {string|null} input.locationReason last location reason from main
 * @param {object} [input.osStatus]       passive macOS reads { screen, screenAsked, microphone }
 */
function buildSourcesState(input = {}) {
  const platform = normalizePlatform(input.platform);
  const ctx = {
    platform,
    wayland: platform === 'linux' && input.wayland === true,
    inputData: input.inputData || {},
    managedLocks: input.managedLocks || {},
    locationFeatureEnabled: input.locationFeatureEnabled === true,
    permissions: input.permissions || {},
    permissionsReady: input.permissionsReady === true,
    locationReason: typeof input.locationReason === 'string' ? input.locationReason : null,
    osStatus: input.osStatus || {}
  };

  const sources = {};
  for (const source of SOURCE_NAMES) {
    const permission = PERMISSION_BY_SOURCE[source](ctx);
    const managed = ctx.managedLocks[source] === true;
    sources[source] = {
      enabled: isSourceEnabled(source, ctx),
      permission,
      required: isRequiredSource(source, permission, managed),
      managed
    };
  }

  // Startup permission checks still running: on Windows and Linux a source not
  // yet checked reads "not-determined" until they finish.
  return { platform, wayland: ctx.wayland, checking: !ctx.permissionsReady, sources };
}

/**
 * Setup needs the screen and active applications on every system, except
 * where they cannot be had: the organization sets the source, the computer's
 * policy blocks it, or the system does not offer it (active applications on
 * Wayland). The web app shows why for each of those.
 */
function isRequiredSource(source, permission, managed) {
  if (source !== 'screen' && source !== 'windows') return false;
  if (managed) return false;
  return permission !== 'unavailable' && permission !== 'restricted';
}

/**
 * Checks a "desktop:sources-set" payload from the web app. The web app is
 * trusted, but its input is still checked. Whether the toggle may change at all
 * is the Setup panel's call (isCaptureToggleDisabled in permissions.js).
 *
 * @returns {{ok: true, source: string, enabled: boolean} | {ok: false, error: string, source?: string}}
 */
function decideSourcesSet(payload, ctx = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, error: 'invalid-payload' };
  }
  const { source, enabled } = payload;
  if (!isSourceName(source) || typeof enabled !== 'boolean') {
    return { ok: false, error: 'invalid-payload' };
  }
  // The Setup panel hides nearby networks without the rollout flag.
  if (source === 'location' && ctx.locationFeatureEnabled !== true) {
    return { ok: false, error: 'unavailable', source };
  }

  return { ok: true, source, enabled };
}

/**
 * Whether an accepted set would change nothing: the source is already in the
 * asked state and, when on, allowed. Running the toggle anyway would raise the
 * OS prompt or open System Settings again and write the settings for nothing.
 * A source that is on but not allowed still runs, as that is how it is fixed.
 * @param {{source: string, enabled: boolean}} decision  an accepted decideSourcesSet result
 * @param {ReturnType<typeof buildSourcesState>} state  the current sources state
 */
function isSourcesSetNoop(decision, state) {
  const info = state && state.sources ? state.sources[decision.source] : null;
  if (!info || info.enabled !== decision.enabled) return false;
  if (!decision.enabled) return true;
  return info.permission === 'granted' || info.permission === 'not-needed';
}

module.exports = {
  SOURCE_NAMES,
  isSourceName,
  buildSourcesState,
  decideSourcesSet,
  isSourcesSetNoop
};
