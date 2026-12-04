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
  SOURCE_NAMES
} = require('../../src/onboarding-sources');

const { loadMainJs, loadPreload } = require('./main-js-sandbox');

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

  test('screen and active applications are required on every system', () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const sources = state({ platform }).sources;
      expect(sources.screen.required).toBe(true);
      expect(sources.windows.required).toBe(true);
      expect(sources.audio.required).toBe(false);
      expect(sources.systemAudio.required).toBe(false);
      expect(sources.location.required).toBe(false);
    }
  });

  test('except where they cannot be had: organization locks, policy, Wayland', () => {
    const locked = state({ managedLocks: { ...NO_LOCKS, screen: true, windows: true } }).sources;
    expect(locked.screen.required).toBe(false);
    expect(locked.windows.required).toBe(false);

    const policy = state({ osStatus: { screen: 'restricted' } }).sources;
    expect(policy.screen.required).toBe(false);
    expect(policy.windows.required).toBe(false);

    const wayland = state({ platform: 'linux', wayland: true }).sources;
    expect(wayland.screen.required).toBe(true);
    expect(wayland.windows.required).toBe(false);
  });

  test('says while the startup permission checks are still running', () => {
    expect(state({ permissionsReady: false }).checking).toBe(true);
    expect(state({ permissionsReady: true }).checking).toBe(false);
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

  test('macOS: active applications follow the Screen Recording grant, not Accessibility', () => {
    // Accessibility granted (permissions.windows) but no Screen Recording: not allowed.
    const noScreen = state({ permissions: { windows: true }, osStatus: { screen: 'denied', screenAsked: true } }).sources;
    expect(noScreen.windows.permission).toBe('denied');
    // Screen Recording alone is enough.
    const screenOnly = state({ permissions: { screen: true, windows: false } }).sources;
    expect(screenOnly.windows.permission).toBe('granted');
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
  const ctx = { locationFeatureEnabled: true };

  test('accepts a known source with a boolean', () => {
    expect(decideSourcesSet({ source: 'audio', enabled: true }, ctx)).toEqual({ ok: true, source: 'audio', enabled: true });
    expect(decideSourcesSet({ source: 'screen', enabled: false }, ctx)).toEqual({ ok: true, source: 'screen', enabled: false });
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

  test('refuses nearby networks without the rollout', () => {
    expect(decideSourcesSet({ source: 'location', enabled: true }, { locationFeatureEnabled: false }).error).toBe('unavailable');
  });
});

describe('sources-set that changes nothing', () => {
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
});

describe('onboarding bridge (host renderer)', () => {
  let bridge;
  let replies;
  let settings;
  let disabledToggles;
  let setCaptureSource;
  let invoke;
  let platform;

  function loadBridge() {
    replies = [];
    settings = { inputData: { ...DEFAULT_INPUT }, managedLocks: { ...NO_LOCKS }, locationFeatureEnabled: true };
    disabledToggles = new Set();
    setCaptureSource = jest.fn(async (source, enabled) => {
      settings.inputData[source] = enabled;
      return true;
    });
    invoke = jest.fn(async () => null);
    global.window = { electronAPI: { get platform() { return platform; }, isWayland: false, invoke } };
    jest.isolateModules(() => {
      jest.doMock('../../src/settings.js', () => ({ getCaptureSourceSettings: () => settings }));
      jest.doMock('../../src/permissions.js', () => ({
        setCaptureSource,
        isCaptureToggleDisabled: (source) => disabledToggles.has(source)
      }));
      jest.doMock('../../src/app-state.js', () => ({
        isAuthenticated: () => true,
        hasScreenCapturePermission: () => true,
        hasWindowsPermission: () => true,
        hasMicrophonePermission: () => true,
        hasSystemAudioPermission: () => true,
        hasLocationPermission: () => true,
        getLocationReason: () => null,
        isPermissionsReady: () => true
      }));
      bridge = require('../../src/onboarding-bridge.js');
    });
  }

  const send = (channel, payload) => bridge.handleOnboardingBridgeMessage(channel, [payload], (replyChannel, reply) => replies.push([replyChannel, reply]));
  const lastReply = () => replies[replies.length - 1];

  beforeEach(() => {
    platform = 'darwin';
    loadBridge();
    global.document = { addEventListener: () => {} };
  });

  afterEach(() => {
    delete global.window;
    delete global.document;
  });

  test('a set that changes nothing answers with the state and runs no toggle', async () => {
    await send('desktop:sources-set', { source: 'audio', enabled: false });
    expect(setCaptureSource).not.toHaveBeenCalled();
    expect(lastReply()[0]).toBe('desktop:sources-state');
    expect(lastReply()[1].error).toBeUndefined();
  });

  test('a change runs the Setup toggle and answers with the new state', async () => {
    await send('desktop:sources-set', { source: 'audio', enabled: true });
    expect(setCaptureSource).toHaveBeenCalledWith('audio', true);
    expect(lastReply()[1].sources.audio.enabled).toBe(true);
    expect(lastReply()[1].error).toBeUndefined();
  });

  test('a toggle the Setup panel has disabled is refused without running it', async () => {
    disabledToggles.add('systemAudio');
    await send('desktop:sources-set', { source: 'systemAudio', enabled: true });
    expect(setCaptureSource).not.toHaveBeenCalled();
    expect(lastReply()[1].error).toBe('unavailable');

    settings.managedLocks.screen = true;
    disabledToggles.add('screen');
    await send('desktop:sources-set', { source: 'screen', enabled: false });
    expect(setCaptureSource).not.toHaveBeenCalled();
    expect(lastReply()[1].error).toBe('managed');
  });

  test('nearby networks without the rollout are refused', async () => {
    settings.locationFeatureEnabled = false;
    await send('desktop:sources-set', { source: 'location', enabled: true });
    expect(setCaptureSource).not.toHaveBeenCalled();
    expect(lastReply()[1].error).toBe('unavailable');
  });

  test('the screenshot test passes only a fixed category to the page', async () => {
    platform = 'linux';
    invoke.mockResolvedValueOnce({ success: false, error: 'Command failed: /home/me/shot -f /tmp/x.png', message: 'secret' });
    await send('desktop:linux-screenshot-test');
    expect(lastReply()).toEqual(['desktop:linux-screenshot-result', { ok: false, error: 'failed' }]);

    invoke.mockResolvedValueOnce({ success: false, error: 'timeout', message: 'secret' });
    await send('desktop:linux-screenshot-test');
    expect(lastReply()).toEqual(['desktop:linux-screenshot-result', { ok: false, error: 'timeout' }]);

    invoke.mockRejectedValueOnce(new Error('/secret/path'));
    await send('desktop:linux-screenshot-test');
    expect(lastReply()).toEqual(['desktop:linux-screenshot-result', { ok: false, error: 'failed' }]);

    invoke.mockResolvedValueOnce({ success: true, message: 'Command test successful' });
    await send('desktop:linux-screenshot-test');
    expect(lastReply()).toEqual(['desktop:linux-screenshot-result', { ok: true }]);
  });

  test('the screenshot test is not run off Linux', async () => {
    await send('desktop:linux-screenshot-test');
    expect(invoke).not.toHaveBeenCalledWith('linux-screenshot:test-saved');
    expect(lastReply()).toEqual(['desktop:linux-screenshot-result', { ok: false, error: 'not-linux' }]);
  });

  test('start recording relays what main answered', async () => {
    invoke.mockResolvedValueOnce({ ok: true, captureStarted: true });
    await send('desktop:start-recording');
    expect(invoke).toHaveBeenCalledWith('onboarding:start-recording');
    expect(lastReply()).toEqual(['desktop:recording-started', { ok: true }]);

    invoke.mockResolvedValueOnce({ ok: false, reason: 'paused' });
    await send('desktop:start-recording');
    expect(lastReply()).toEqual(['desktop:recording-started', { ok: false, reason: 'paused' }]);
  });
});

describe('portal page side of the bridge', () => {
  function loadPortalPreload() {
    const posted = [];
    const loaded = loadPreload('src/portal-preload.js', {
      window: { postMessage: (message, origin) => posted.push([message, origin]) }
    });
    return { ...loaded, posted };
  }

  test.each([
    'desktop:sources-request',
    'desktop:sources-set',
    'desktop:linux-screenshot-test',
    'desktop:start-recording'
  ])('the portal may send %s to the host', (channel) => {
    const { exposed, ipcRenderer } = loadPortalPreload();
    expect(exposed.__electronIpcRenderer.sendToHost(channel, { source: 'audio', enabled: true })).toBe(true);
    expect(ipcRenderer.sent).toEqual([[channel, { source: 'audio', enabled: true }]]);
  });

  test('the host advertises onboarding-sources and posts every reply back to the trusted origin', () => {
    const { exposed, ipcRenderer, posted } = loadPortalPreload();
    expect(exposed.Donethat.host.capabilities).toContain('onboarding-sources');
    for (const reply of ['desktop:sources-state', 'desktop:linux-screenshot-result', 'desktop:recording-started']) {
      ipcRenderer.emit(reply, { ok: true });
      expect(posted[posted.length - 1]).toEqual([
        { source: 'donethat-desktop', type: reply, payload: { ok: true } },
        'https://app.donethat.ai'
      ]);
    }
  });
});

describe('onboarding bridge wiring', () => {
  test('the four channels are routed only from the trusted portal view', () => {
    // index.js is the whole host window (Firebase, DOM); its routing is checked as text.
    const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
    expect(index).toMatch(/else if \(isOnboardingBridgeChannel\(event\.channel\)\) \{\s*(\/\/[^\n]*\n\s*)*if \(!isTrustedPortalView\(view\)\) return;/);
    expect(index).toContain('if (!isActivePortalView() || !isTrustedPortalView(view)) return;');
  });

  test('the host renderer can reach the main handlers it needs', () => {
    const { exposed, ipcRenderer } = loadPreload('src-main/preload.js');
    for (const channel of ['onboarding:start-recording', 'onboarding:os-permission-status', 'onboarding:get-hold-state', 'linux-screenshot:test-saved']) {
      exposed.electronAPI.invoke(channel);
    }
    expect(ipcRenderer.sent.map(([channel]) => channel)).toEqual([
      'onboarding:start-recording',
      'onboarding:os-permission-status',
      'onboarding:get-hold-state',
      'linux-screenshot:test-saved'
    ]);
  });
});

describe('main: OS permission reads for the setup flow', () => {
  function readStatus(platform) {
    const getMediaAccessStatus = jest.fn(() => 'granted');
    const { handlers } = loadMainJs({ ipc: ['onboarding:os-permission-status'] }, {
      process: { platform },
      require: (id) => (id === 'electron' ? { systemPreferences: { getMediaAccessStatus } } : null),
      getMacScreenAccessStatus: () => 'denied',
      wasMacScreenPermissionAsked: () => true
    });
    return { status: handlers['onboarding:os-permission-status'](), getMediaAccessStatus };
  }

  test.each(['win32', 'linux'])('%s: nothing is read from the OS', (platform) => {
    const { status, getMediaAccessStatus } = readStatus(platform);
    expect(status).toEqual({ screen: null, screenAsked: false, microphone: null });
    expect(getMediaAccessStatus).not.toHaveBeenCalled();
  });

  test('macOS: screen, whether it was asked, and the microphone', () => {
    const { status } = readStatus('darwin');
    expect(status).toEqual({ screen: 'denied', screenAsked: true, microphone: 'granted' });
  });
});
