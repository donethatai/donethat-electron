/**
 * "desktop:sources-state" is what the web app's setup flow renders the
 * recording sources step from, and "desktop:sources-set" is how it changes
 * them. These pin the shape per platform and the changes the host refuses.
 */

const fs = require('fs');
const path = require('path');
const { buildSourcesState, decideSourcesSet, SOURCE_NAMES } = require('../../src/onboarding-sources');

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
    const fresh = state({ osStatus: { screen: 'not-determined', microphone: 'not-determined' } }).sources;
    expect(fresh.screen.permission).toBe('not-determined');
    expect(fresh.windows.permission).toBe('not-determined');
    expect(fresh.audio.permission).toBe('not-determined');
    expect(fresh.systemAudio.permission).toBe('not-determined');

    const refused = state({ osStatus: { screen: 'denied', microphone: 'denied' } }).sources;
    expect(refused.screen.permission).toBe('denied');
    expect(refused.audio.permission).toBe('denied');
    expect(refused.systemAudio.permission).toBe('denied');

    expect(state({ osStatus: { screen: 'restricted' } }).sources.screen.permission).toBe('restricted');
  });

  test('macOS location reports the Location Services grant', () => {
    expect(state({ permissions: { location: true } }).sources.location.permission).toBe('granted');
    expect(state({ locationReason: 'denied' }).sources.location.permission).toBe('denied');
    expect(state({ locationReason: 'notDetermined' }).sources.location.permission).toBe('not-determined');
    expect(state({ locationReason: null }).sources.location.permission).toBe('not-determined');
  });

  test('Windows: screen, apps and meeting audio need nothing', () => {
    const sources = state({ platform: 'win32', osStatus: { microphone: 'granted' } }).sources;
    expect(sources.screen.permission).toBe('not-needed');
    expect(sources.windows.permission).toBe('not-needed');
    expect(sources.systemAudio.permission).toBe('not-needed');
    expect(sources.location.permission).toBe('not-needed');
    expect(sources.audio.permission).toBe('granted');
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

  test('the host renderer can reach the main handlers it needs', () => {
    const preload = fs.readFileSync(path.join(ROOT, 'src-main', 'preload.js'), 'utf8');
    const start = preload.indexOf('const validInvokeChannels');
    const invoke = preload.slice(start, preload.indexOf(']', start));
    for (const channel of ['onboarding:start-recording', 'onboarding:os-permission-status', 'linux-screenshot:test-saved']) {
      expect(invoke).toContain(`'${channel}'`);
    }
  });
});
