/**
 * New accounts hold recording until the web app's setup flow finishes. The
 * owner's requirement: existing users must never stop recording, so anything
 * but an explicit `holdRecording: true` from the server must leave recording
 * alone, and the hold must let go as soon as the flag turns false.
 */

require('./mocks');

const fs = require('fs');
const path = require('path');
const { createOnboardingHold } = require('../onboardingHold');

const ROOT = path.join(__dirname, '..', '..');

describe('onboarding hold decision', () => {
  test('nothing holds before a settings snapshot arrives', () => {
    expect(createOnboardingHold().isActive()).toBe(false);
  });

  test.each([
    ['an absent flag', { uid: 'a', requestedAt: 1 }],
    ['false', { hold: false, uid: 'a', requestedAt: 1 }],
    ['the string "true"', { hold: 'true', uid: 'a', requestedAt: 1 }],
    ['1', { hold: 1, uid: 'a', requestedAt: 1 }],
    ['null', { hold: null, uid: 'a', requestedAt: 1 }],
    ['an empty payload', {}],
    ['no payload', undefined],
    ['a non-object payload', 'hold']
  ])('%s never holds', (_label, snapshot) => {
    const hold = createOnboardingHold();
    expect(hold.applySnapshot(snapshot)).toBe(false);
    expect(hold.isActive()).toBe(false);
  });

  test('an explicit true holds, and false releases it', () => {
    const hold = createOnboardingHold();
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 10 })).toBe(true);
    expect(hold.applySnapshot({ hold: false, uid: 'a', requestedAt: 20 })).toBe(false);
    expect(hold.isActive()).toBe(false);
  });

  test('a snapshot without the flag releases a hold too', () => {
    const hold = createOnboardingHold();
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 10 });
    expect(hold.applySnapshot({ uid: 'a', requestedAt: 20 })).toBe(false);
  });

  test('a false is never ignored, even when it looks older than the hold', () => {
    const hold = createOnboardingHold();
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 50 });
    expect(hold.applySnapshot({ hold: false, uid: 'a', requestedAt: 10 })).toBe(false);
  });

  test('a local release survives a snapshot that was requested before it', () => {
    let clock = 100;
    const hold = createOnboardingHold({ now: () => clock });
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });

    hold.release();
    expect(hold.isActive()).toBe(false);

    // Requested at 95, answered after the click: stale.
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 95 })).toBe(false);
    // No timestamp: cannot be ordered, so it does not undo a release.
    expect(hold.applySnapshot({ hold: true, uid: 'a' })).toBe(false);
  });

  test('a snapshot requested after the release that still says true holds again', () => {
    let clock = 100;
    const hold = createOnboardingHold({ now: () => clock });
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    hold.release();
    clock = 200;
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 150 })).toBe(true);
  });

  test('a stale true arriving after a newer false does not hold again', () => {
    const hold = createOnboardingHold();
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 10 });
    hold.applySnapshot({ hold: false, uid: 'a', requestedAt: 30 });
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 20 })).toBe(false);
  });

  test('switching account drops the previous account\'s release', () => {
    let clock = 100;
    const hold = createOnboardingHold({ now: () => clock });
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    hold.release();

    // Account b's snapshot was requested before a's release, but it is b's.
    expect(hold.applySnapshot({ hold: true, uid: 'b', requestedAt: 95 })).toBe(true);
  });

  test('reset clears the hold and any release', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    hold.reset();
    expect(hold.isActive()).toBe(false);
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 1 })).toBe(true);
  });
});

describe('onboarding hold in the state manager', () => {
  let mocks;
  let mainStateModule;
  let state;
  let checkRecording;

  function makeMockEvent() {
    return {
      sender: {
        getOwnerBrowserWindow: () => ({
          webContents: { send: jest.fn() },
          show: jest.fn(),
          focus: jest.fn(),
          isDestroyed: () => false
        })
      }
    };
  }

  function sendIpc(channel, payload) {
    const handler = mocks.mockIpcMain.on.mock.calls.find((call) => call[0] === channel);
    if (!handler) throw new Error(`${channel} IPC handler was never registered`);
    handler[1](makeMockEvent(), payload);
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-11T12:00:00'));
    jest.resetModules();
    mocks = require('./mocks');
    mainStateModule = require('../main-state');
    mocks.mockStore.set('userWorkdays', [0, 1, 2, 3, 4, 5, 6]);
    mocks.mockStore.set('userWorkhours', { start: '00:00', end: '23:59' });
    checkRecording = jest.fn();
    state = await mainStateModule.initState({
      checkRecording,
      navigateToView: jest.fn(),
      mainWindow: {
        webContents: { send: jest.fn() },
        show: jest.fn(),
        focus: jest.fn(),
        isDestroyed: () => false
      },
      overlayWindow: null
    });
    mainStateModule.loadWorkSettings();
    sendIpc('login', 'token');
    checkRecording.mockClear();
  });

  afterEach(() => {
    try { mainStateModule.stopStateValidation(); } catch (_) {}
    try { state.cleanupOnQuit(); } catch (_) {}
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const holdChecks = () => checkRecording.mock.calls.filter(([source]) => source === 'onboarding-hold');

  test('an existing account (flag absent or false) is never held', () => {
    expect(state.isOnboardingHoldActive()).toBe(false);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    sendIpc('updateOnboardingHold', { uid: 'u1', requestedAt: Date.now() });
    sendIpc('updateOnboardingHold', undefined);
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(holdChecks()).toHaveLength(0);
  });

  test('true holds, and turning false releases it and re-checks recording', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(true);
    expect(holdChecks()).toHaveLength(1);

    jest.advanceTimersByTime(1000);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(holdChecks()).toHaveLength(2);
  });

  test('logout clears the hold', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    sendIpc('logout');
    expect(state.isOnboardingHoldActive()).toBe(false);
  });

  test('the renderer resetting on sign-out clears the hold', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    jest.advanceTimersByTime(10);
    sendIpc('updateOnboardingHold', { hold: false, uid: null, requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
  });

  test('a local release holds until a newer snapshot says otherwise', () => {
    const requestedBeforeClick = Date.now();
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: requestedBeforeClick });
    jest.advanceTimersByTime(500);

    expect(state.releaseOnboardingHold()).toBe(true);
    expect(state.isOnboardingHoldActive()).toBe(false);

    // Still in flight when the web app said start.
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: requestedBeforeClick + 100 });
    expect(state.isOnboardingHoldActive()).toBe(false);
  });

  test('the hold never touches pause: a pause set during it stays a pause', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    state.pauseRecording(60 * 60 * 1000, null);
    expect(state.isPaused()).toBe(true);

    jest.advanceTimersByTime(1000);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(state.isPaused()).toBe(true);

    state.releaseOnboardingHold();
    expect(state.isPaused()).toBe(true);
  });

  test('a hold that was never set is not "released" by start recording', () => {
    expect(state.releaseOnboardingHold()).toBe(false);
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(state.isPaused()).toBe(false);
  });
});

describe('onboarding hold wiring', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

  test('the recording decision excludes the hold, and only an explicit true holds', () => {
    expect(main).toMatch(/const isOnboardingHold = stateManager\?\.isOnboardingHoldActive\?\.\(\) === true;/);
    expect(main).toMatch(/const shouldBeRecording = [^\n]*&& !isOnboardingHold;/);
  });

  test('the tray says what is needed while held', () => {
    expect(main).toContain("label: 'Finish setup to start recording'");
  });

  test('the renderer forwards only an explicit true through an allowlisted channel', () => {
    const settings = fs.readFileSync(path.join(ROOT, 'src', 'settings.js'), 'utf8');
    expect(settings).toContain('hold: settings?.onboarding?.holdRecording === true');
    const preload = fs.readFileSync(path.join(ROOT, 'src-main', 'preload.js'), 'utf8');
    const start = preload.indexOf('const validSendChannels');
    expect(preload.slice(start, preload.indexOf(']', start))).toContain("'updateOnboardingHold'");
  });
});
