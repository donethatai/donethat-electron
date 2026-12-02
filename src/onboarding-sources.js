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

// macOS/Windows media access status (systemPreferences.getMediaAccessStatus).
function fromOsStatus(status) {
  return OS_PERMISSION_STATES.has(status) ? status : null;
}

function screenPermission(ctx) {
  if (ctx.platform === 'win32') return 'not-needed';
  if (ctx.permissions.screen) return 'granted';
  if (ctx.platform === 'darwin') {
    const os = fromOsStatus(ctx.osStatus.screen);
    // TCC says granted but our probe has not confirmed it yet: still to check.
    if (os && os !== 'granted') return os;
    return 'not-determined';
  }
  return ctx.permissionsReady ? 'denied' : 'not-determined';
}

function windowsPermission(ctx) {
  if (ctx.platform === 'win32') return 'not-needed';
  if (ctx.platform === 'linux' && ctx.wayland) return 'unavailable';
  if (ctx.permissions.windows) return 'granted';
  // macOS cannot tell a refused Accessibility grant from one never asked for;
  // asking again raises the prompt or opens System Settings either way.
  if (ctx.platform === 'darwin') return 'not-determined';
  return ctx.permissionsReady ? 'denied' : 'not-determined';
}

function microphonePermission(ctx) {
  const os = fromOsStatus(ctx.osStatus.microphone);
  if (os) return os;
  return ctx.permissions.audio ? 'granted' : 'not-determined';
}

function systemAudioPermission(ctx) {
  if (ctx.platform !== 'darwin') return 'not-needed';
  if (ctx.permissions.systemAudio) return 'granted';
  // On macOS meeting audio rides on the screen recording grant.
  const screen = fromOsStatus(ctx.osStatus.screen);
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
 * @param {object} [input.osStatus]       passive OS reads { screen, microphone }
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
    sources[source] = {
      enabled: isSourceEnabled(source, ctx),
      permission: PERMISSION_BY_SOURCE[source](ctx),
      required: platform === 'darwin' && (source === 'screen' || source === 'windows'),
      managed: ctx.managedLocks[source] === true
    };
  }

  return { platform, wayland: ctx.wayland, sources };
}

/**
 * Checks a "desktop:sources-set" payload from the web app and whether the
 * change may be made. The web app is trusted, but its input is still checked.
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

  const managedLocks = ctx.managedLocks || {};
  if (managedLocks[source] === true) return { ok: false, error: 'managed', source };

  const platform = normalizePlatform(ctx.platform);
  if (source === 'windows' && enabled && platform === 'linux' && ctx.wayland === true) {
    return { ok: false, error: 'unavailable', source };
  }
  if (source === 'location' && ctx.locationFeatureEnabled !== true) {
    return { ok: false, error: 'unavailable', source };
  }
  // Same rule as the Setup panel: meeting audio needs the microphone on.
  if (source === 'systemAudio' && enabled && (ctx.inputData || {}).audio !== true) {
    return { ok: false, error: 'requires-microphone', source };
  }

  return { ok: true, source, enabled };
}

module.exports = {
  SOURCE_NAMES,
  isSourceName,
  buildSourcesState,
  decideSourcesSet
};
