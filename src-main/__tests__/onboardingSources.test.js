/**
 * "desktop:sources-state" is what the web app's setup flow renders the
 * recording sources step from, and "desktop:sources-set" is how it changes
 * them. These pin the shape per platform and the changes the host refuses.
 */

const fs = require('fs');
const path = require('path');
const {
  buildSourcesState,
  decideSourcesSet,
  isSourcesSetNoop,
  createSourcesSetLimiter,
  SOURCES_SET_MIN_INTERVAL_MS,
  SOURCE_NAMES
} = require('../../src/onboarding-sources');

const ROOT = path.join(__dirname, '..', '..');

const DEFAULT_INPUT = { windows: true, audio: false, systemAudio: false, screen: true, location: false };
const NO_LOCKS = { windows: false, audio: false, systemAudio: false, screen: false, location: false };

function state(overrides = {}) {
  return buildSourcesState({
    platform: 'darwin',
    wayland: false,
    inputData: DEFAULT_INPUT,
    managedLocks: NO_LOCKS,
    locationFeatureEnabled: true,
    permissions: {},
    permissionsReady: true,
    locationReason: null,
    osStatus: {},
    ...overrides
  });
}

describe('buildSourcesState', () => {
  test('always reports every source with the contract fields', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const result = state({ platform });
      expect(result.platform).toBe(platform);
      expect(Object.keys(result.sources)).toEqual(SOURCE_NAMES);
      for (const source of SOURCE_NAMES) {
        expect(Object.keys(result.sources[source]).sort()).toEqual(['enabled', 'managed', 'permission', 'required']);
      }
    }
  });

  test('screen and active applications are required on macOS only', () => {
    const mac = state({ platform: 'darwin' }).sources;
    expect(mac.screen.required).toBe(true);
    expect(mac.windows.required).toBe(true);
    expect(mac.audio.required).toBe(false);
    expect(mac.systemAudio.required).toBe(false);
    expect(mac.location.required).toBe(false);

    for (const platform of ['win32', 'linux']) {
      const sources = state({ platform }).sources;
      for (const source of SOURCE_NAMES) expect(sources[source].required).toBe(false);
    }
  });

  test('managed follows the organization locks', () => {
    const sources = state({ managedLocks: { ...NO_LOCKS, audio: true, screen: true } }).sources;
    expect(sources.audio.managed).toBe(true);
    expect(sources.screen.managed).toBe(true);
    expect(sources.windows.managed).toBe(false);
  });

  test('enabled mirrors the user\'s toggles', () => {
    const sources = state({ inputData: { ...DEFAULT_INPUT, audio: true, screen: false } }).sources;
    expect(sources.audio.enabled).toBe(true);
    expect(sources.screen.enabled).toBe(false);
    expect(sources.windows.enabled).toBe(true);
  });

  test('macOS: granted, not yet asked and refused are told apart', () => {
    expect(state({ permissions: { screen: true, windows: true } }).sources.screen.permission).toBe('granted');

    // macOS reads Screen Recording as "denied" for an app it never asked.
    const neverAsked = state({ osStatus: { screen: 'denied', microphone: 'not-determined' } }).sources;
    expect(neverAsked.screen.permission).toBe('not-determined');
    expect(neverAsked.windows.permission).toBe('not-determined');
    expect(neverAsked.audio.permission).toBe('not-determined');
    expect(neverAsked.systemAudio.permission).toBe('not-determined');

    const refused = state({ osStatus: { screen: 'denied', screenAsked: true, microphone: 'denied' } }).sources;
    expect(refused.screen.permission).toBe('denied');
    expect(refused.audio.permission).toBe('denied');
    expect(refused.systemAudio.permission).toBe('denied');

    expect(state({ osStatus: { screen: 'restricted' } }).sources.screen.permission).toBe('restricted');
    expect(state({ osStatus: { screen: 'restricted' } }).sources.systemAudio.permission).toBe('restricted');
    // Granted by TCC but not yet confirmed by the app's probe: still to check.
    expect(state({ osStatus: { screen: 'granted', screenAsked: true } }).sources.screen.permission).toBe('not-determined');
  });

  test('macOS: an unreadable screen status is not-determined', () => {
    for (const screen of [null, 'unknown', undefined]) {
      expect(state({ osStatus: { screen } }).sources.screen.permission).toBe('not-determined');
    }
  });
  test('macOS location reports the Location Services grant', () => {
    expect(state({ permissions: { location: true } }).sources.location.permission).toBe('granted');
    expect(state({ locationReason: 'denied' }).sources.location.permission).toBe('denied');
    expect(state({ locationReason: 'notDetermined' }).sources.location.permission).toBe('not-determined');
    expect(state({ locationReason: null }).sources.location.permission).toBe('not-determined');
  });

  test('Windows: apps, meeting audio and networks need nothing', () => {
    const sources = state({ platform: 'win32', permissions: { screen: true } }).sources;
    expect(sources.windows.permission).toBe('not-needed');
    expect(sources.systemAudio.permission).toBe('not-needed');
    expect(sources.location.permission).toBe('not-needed');
  });

  test('Windows: screen reports the app\'s own screen check', () => {
    expect(state({ platform: 'win32', permissions: { screen: true } }).sources.screen.permission).toBe('granted');
    expect(state({ platform: 'win32', permissions: { screen: false } }).sources.screen.permission).toBe('denied');
    expect(state({ platform: 'win32', permissionsReady: false }).sources.screen.permission).toBe('not-determined');
  });

  test('Windows and Linux: the microphone follows the app\'s own check, never an OS status', () => {
    for (const platform of ['win32', 'linux']) {
      expect(state({ platform, permissions: { audio: true }, osStatus: { microphone: 'denied' } }).sources.audio.permission).toBe('granted');
      expect(state({ platform, permissions: { audio: false }, osStatus: { microphone: 'granted' } }).sources.audio.permission).toBe('not-determined');
    }
  });

  test('Linux: screen follows the screenshot probe, apps unavailable on Wayland', () => {
    const x11 = state({ platform: 'linux', permissions: { screen: true, windows: true } });
    expect(x11.wayland).toBe(false);
    expect(x11.sources.screen.permission).toBe('granted');
    expect(x11.sources.windows.permission).toBe('granted');
    expect(x11.sources.systemAudio.permission).toBe('not-needed');

    expect(state({ platform: 'linux' }).sources.screen.permission).toBe('denied');
    expect(state({ platform: 'linux', permissionsReady: false }).sources.screen.permission).toBe('not-determined');

    const wayland = state({ platform: 'linux', wayland: true, permissions: { windows: true } });
    expect(wayland.wayland).toBe(true);
    expect(wayland.sources.windows.permission).toBe('unavailable');
    expect(wayland.sources.windows.enabled).toBe(false);
  });

  test('wayland is only ever reported on Linux', () => {
    expect(state({ platform: 'darwin', wayland: true }).wayland).toBe(false);
  });

  test('without the location rollout flag, nearby networks are unavailable and off', () => {
    const sources = state({ locationFeatureEnabled: false, inputData: { ...DEFAULT_INPUT, location: true } }).sources;
    expect(sources.location.permission).toBe('unavailable');
    expect(sources.location.enabled).toBe(false);
  });

  test('missing input falls back to safe values instead of throwing', () => {
    const result = buildSourcesState();
    expect(result.platform).toBe('linux');
    expect(result.sources.screen.enabled).toBe(false);
    expect(result.sources.screen.managed).toBe(false);
  });
});

describe('decideSourcesSet', () => {
  const ctx = { platform: 'darwin', inputData: DEFAULT_INPUT, managedLocks: NO_LOCKS, locationFeatureEnabled: true };

  test('accepts a known source with a boolean', () => {
    expect(decideSourcesSet({ source: 'audio', enabled: true }, ctx)).toEqual({ ok: true, source: 'audio', enabled: true });
    expect(decideSourcesSet({ source: 'screen', enabled: false }, ctx)).toEqual({ ok: true, source: 'screen', enabled: false });
  });

  test('refuses any change to a source the organization manages', () => {
    const locked = { ...ctx, managedLocks: { ...NO_LOCKS, screen: true, audio: true } };
    expect(decideSourcesSet({ source: 'screen', enabled: false }, locked)).toEqual({ ok: false, error: 'managed', source: 'screen' });
    expect(decideSourcesSet({ source: 'audio', enabled: true }, locked)).toEqual({ ok: false, error: 'managed', source: 'audio' });
    expect(decideSourcesSet({ source: 'windows', enabled: true }, locked).ok).toBe(true);
  });

  test.each([
    ['no payload', undefined],
    ['a string', 'screen'],
    ['an array', ['screen', true]],
    ['an unknown source', { source: 'camera', enabled: true }],
    ['a prototype key', { source: '__proto__', enabled: true }],
    ['a constructor key', { source: 'constructor', enabled: true }],
    ['a non-boolean enabled', { source: 'audio', enabled: 'true' }],
    ['a missing enabled', { source: 'audio' }]
  ])('rejects %s', (_label, payload) => {
    expect(decideSourcesSet(payload, ctx)).toEqual({ ok: false, error: 'invalid-payload' });
  });

  test('refuses active applications on Wayland and nearby networks without the rollout', () => {
    expect(decideSourcesSet({ source: 'windows', enabled: true }, { ...ctx, platform: 'linux', wayland: true }).error).toBe('unavailable');
    expect(decideSourcesSet({ source: 'location', enabled: true }, { ...ctx, locationFeatureEnabled: false }).error).toBe('unavailable');
  });

  test('meeting audio needs the microphone on, as in the Setup panel', () => {
    expect(decideSourcesSet({ source: 'systemAudio', enabled: true }, ctx).error).toBe('requires-microphone');
    const micOn = { ...ctx, inputData: { ...DEFAULT_INPUT, audio: true } };
    expect(decideSourcesSet({ source: 'systemAudio', enabled: true }, micOn).ok).toBe(true);
    expect(decideSourcesSet({ source: 'systemAudio', enabled: false }, ctx).ok).toBe(true);
  });
});

describe('sources-set that changes nothing, and the per-source limit', () => {
  const macState = (overrides) => state(overrides);

  test('a set to the state the source already has is ignored', () => {
    const current = macState({ inputData: { ...DEFAULT_INPUT, audio: false }, permissions: { screen: true } });
    expect(isSourcesSetNoop({ source: 'audio', enabled: false }, current)).toBe(true);
    expect(isSourcesSetNoop({ source: 'screen', enabled: true }, current)).toBe(true);
  });

  test('a real change is not ignored', () => {
    const current = macState({ permissions: { screen: true } });
    expect(isSourcesSetNoop({ source: 'audio', enabled: true }, current)).toBe(false);
    expect(isSourcesSetNoop({ source: 'screen', enabled: false }, current)).toBe(false);
  });

  test('on but not allowed still runs: that is how the permission is fixed', () => {
    const current = macState({ permissions: { screen: false }, osStatus: { screen: 'denied', screenAsked: true } });
    expect(isSourcesSetNoop({ source: 'screen', enabled: true }, current)).toBe(false);
  });

  test('not-needed counts as allowed', () => {
    const current = state({ platform: 'win32', inputData: { ...DEFAULT_INPUT, windows: true } });
    expect(isSourcesSetNoop({ source: 'windows', enabled: true }, current)).toBe(true);
  });

  test('at most one effective call per source every 2 seconds, never two at once', () => {
    let clock = 0;
    const limiter = createSourcesSetLimiter({ now: () => clock });
    expect(SOURCES_SET_MIN_INTERVAL_MS).toBe(2000);
    expect(limiter.tryBegin('screen')).toBe(true);
    // Still waiting on the OS prompt.
    clock = 5000;
    expect(limiter.tryBegin('screen')).toBe(false);
    limiter.end('screen');
    expect(limiter.tryBegin('screen')).toBe(true);
    limiter.end('screen');
    clock = 6999;
    expect(limiter.tryBegin('screen')).toBe(false);
    // Other sources are not affected.
    expect(limiter.tryBegin('audio')).toBe(true);
    clock = 7000;
    expect(limiter.tryBegin('screen')).toBe(true);
  });

  test('the bridge checks for a no-op and the limit before running the toggle', () => {
    const bridge = fs.readFileSync(path.join(ROOT, 'src', 'onboarding-bridge.js'), 'utf8');
    const body = bridge.slice(bridge.indexOf('async function handleSourcesSet'), bridge.indexOf('async function handleLinuxScreenshotTest'));
    const noop = body.indexOf('isSourcesSetNoop(');
    const limit = body.indexOf('sourcesSetLimiter.tryBegin(');
    const run = body.indexOf('setCaptureSource(');
    expect(noop).toBeGreaterThan(-1);
    expect(limit).toBeGreaterThan(noop);
    expect(run).toBeGreaterThan(limit);
    expect(body).toContain('sourcesSetLimiter.end(decision.source)');
  });
});

describe('onboarding bridge wiring', () => {
  const portal = fs.readFileSync(path.join(ROOT, 'src', 'portal-preload.js'), 'utf8');
  const allow = portal.slice(portal.indexOf('ALLOWED_SEND_TO_HOST_CHANNELS'), portal.indexOf('];'));

  test.each([
    'desktop:sources-request',
    'desktop:sources-set',
    'desktop:linux-screenshot-test',
    'desktop:start-recording'
  ])('the portal may send %s', (channel) => {
    expect(allow).toContain(`'${channel}'`);
  });

  test('the host advertises onboarding-sources and posts every reply back', () => {
    expect(portal).toMatch(/HOST_CAPABILITIES = \[[^\]]*'onboarding-sources'/);
    for (const reply of ['desktop:sources-state', 'desktop:linux-screenshot-result', 'desktop:recording-started']) {
      expect(portal).toContain(`'${reply}'`);
    }
  });

  test('the four channels are routed only from the trusted portal view', () => {
    const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
    expect(index).toMatch(/else if \(isOnboardingBridgeChannel\(event\.channel\)\) \{\s*(\/\/[^\n]*\n\s*)*if \(!isTrustedPortalView\(view\)\) return;/);
    expect(index).toContain('if (!isActivePortalView() || !isTrustedPortalView(view)) return;');
  });

  test('the screenshot test never passes error text through to the page', () => {
    const bridge = fs.readFileSync(path.join(ROOT, 'src', 'onboarding-bridge.js'), 'utf8');
    const body = bridge.slice(bridge.indexOf('async function handleLinuxScreenshotTest'), bridge.indexOf('async function handleStartRecording'));
    expect(body).not.toMatch(/\.message/);
    expect(body).toContain("SCREENSHOT_TEST_ERRORS.has(result?.error) ? result.error : 'failed'");
  });

  test('start recording only acts for an account held this session', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const handler = main.slice(main.indexOf("ipcMain.handle('onboarding:start-recording'"), main.indexOf("ipcMain.handle('onboarding:os-permission-status'"));
    const guard = handler.indexOf('if (!setupFinishing) return { ok: true, captureStarted: false };');
    expect(guard).toBeGreaterThan(-1);
    expect(handler.indexOf('releaseOnboardingHold()')).toBeGreaterThan(guard);
    expect(handler.indexOf('captureNow()')).toBeGreaterThan(guard);
    expect(handler).toContain('wasOnboardingHeldThisSession');
  });

  test('main reads no OS microphone status off macOS', () => {
    const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const handler = main.slice(main.indexOf("ipcMain.handle('onboarding:os-permission-status'"), main.indexOf("ipcMain.handle('onboarding:get-hold-state'"));
    expect(handler).toContain("if (process.platform !== 'darwin') return status;");
    expect(handler.indexOf("getMediaAccessStatus('microphone')")).toBeGreaterThan(handler.indexOf("if (process.platform !== 'darwin') return status;"));
  });

  test('the host renderer can reach the main handlers it needs', () => {
    const preload = fs.readFileSync(path.join(ROOT, 'src-main', 'preload.js'), 'utf8');
    const start = preload.indexOf('const validInvokeChannels');
    const invoke = preload.slice(start, preload.indexOf(']', start));
    for (const channel of ['onboarding:start-recording', 'onboarding:os-permission-status', 'onboarding:get-hold-state', 'linux-screenshot:test-saved']) {
      expect(invoke).toContain(`'${channel}'`);
    }
  });
});
