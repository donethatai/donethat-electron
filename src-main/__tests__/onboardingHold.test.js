/**
 * New accounts hold recording until the web app's setup flow passes its
 * privacy step. The owner's requirement: existing users must never stop
 * recording, so anything but an explicit `holdRecording: true` from the server
 * must leave recording alone once their settings arrive (waiting for them is
 * bounded by PENDING_HOLD_MS), and the hold must let go as soon as the flag
 * turns false.
 */

require('./mocks');

const fs = require('fs');
const path = require('path');
const { createOnboardingHold, uidFromIdToken, PENDING_HOLD_MS } = require('../onboardingHold');
const { loadMainJs, loadPreload } = require('./main-js-sandbox');

function idToken(uid) {
  return `h.${Buffer.from(JSON.stringify({ user_id: uid, sub: uid })).toString('base64url')}.s`;
}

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

  test('a local release sticks: no later snapshot for the account holds again', () => {
    let clock = 100;
    const hold = createOnboardingHold({ now: () => clock });
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    expect(hold.release()).toBe(true);
    clock = 200;
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 150 })).toBe(false);
    expect(hold.applySnapshot({ hold: true, until: 10_000, uid: 'a', requestedAt: 190 })).toBe(false);
    expect(hold.isActive()).toBe(false);
  });

  test('a local release ends with the session: after reset the account can be held again', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    hold.release();
    hold.reset();
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 95 })).toBe(true);
  });

  test('holdRecordingUntil lets go on this clock, and later snapshots do not hold again', () => {
    let clock = 1_000;
    const hold = createOnboardingHold({ now: () => clock });
    expect(hold.applySnapshot({ hold: true, until: 5_000, uid: 'a', requestedAt: 900 })).toBe(true);
    expect(hold.expiresAt()).toBe(5_000);
    clock = 4_999;
    expect(hold.isActive()).toBe(true);
    clock = 5_000;
    expect(hold.isActive()).toBe(false);
    expect(hold.expiresAt()).toBeNull();
    expect(hold.applySnapshot({ hold: true, until: 9_000, uid: 'a', requestedAt: 6_000 })).toBe(false);
  });

  test('a snapshot whose window already passed never holds', () => {
    const hold = createOnboardingHold({ now: () => 10_000 });
    expect(hold.applySnapshot({ hold: true, until: 9_999, uid: 'a', requestedAt: 1 })).toBe(false);
    expect(hold.wasHeldThisSession()).toBe(true);
  });

  test.each([['null', null], ['a string', '5000'], ['zero', 0], ['NaN', NaN]])(
    'an unusable holdRecordingUntil (%s) is ignored', (_label, until) => {
      const hold = createOnboardingHold({ now: () => 10_000 });
      expect(hold.applySnapshot({ hold: true, until, uid: 'a', requestedAt: 1 })).toBe(true);
      expect(hold.expiresAt()).toBeNull();
    });

  test('a held account from the store starts held; nothing stored waits for its first snapshot', () => {
    const stored = createOnboardingHold({ now: () => 100 });
    stored.setAccount('a', { until: 1_000 });
    expect(stored.isActive()).toBe(true);
    expect(stored.isPending()).toBe(false);

    const fresh = createOnboardingHold({ now: () => 100 });
    fresh.setAccount('a', null);
    expect(fresh.isActive()).toBe(true);
    expect(fresh.isPending()).toBe(true);
    expect(fresh.wasHeldThisSession()).toBe(false);

    const expired = createOnboardingHold({ now: () => 2_000 });
    expired.setAccount('a', { until: 1_000 });
    expect(expired.isActive()).toBe(false);
  });

  test.each([
    ['false', { hold: false }, false],
    ['an absent flag (old backend)', {}, false],
    ['true', { hold: true }, true]
  ])('a pending account\'s first snapshot (%s) decides', (_label, fields, held) => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.setAccount('a', null);
    expect(hold.applySnapshot({ ...fields, uid: 'a', requestedAt: 50 })).toBe(held);
    expect(hold.isPending()).toBe(false);
    expect(hold.isActive()).toBe(held);
  });

  test('pending lets go by itself when no snapshot arrives in time', () => {
    let clock = 1_000;
    const hold = createOnboardingHold({ now: () => clock });
    hold.setAccount('a', null);
    expect(hold.expiresAt()).toBe(1_000 + PENDING_HOLD_MS);
    clock += PENDING_HOLD_MS - 1;
    expect(hold.isActive()).toBe(true);
    clock += 1;
    expect(hold.isActive()).toBe(false);
    expect(hold.isPending()).toBe(false);
    expect(hold.expiresAt()).toBeNull();
    // The server can still hold it once its settings do arrive.
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: clock })).toBe(true);
  });

  test('pending is not resolved by the sign-out reset or by another account\'s answer', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.setAccount('a');
    hold.setAccount('b', null);
    hold.applySnapshot({ hold: false, uid: null, requestedAt: 90 });
    hold.applySnapshot({ hold: false, uid: 'a', requestedAt: 95 });
    expect(hold.isPending()).toBe(true);
  });

  test('a snapshot before the token resolves the account, so the token does not make it pending', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.applySnapshot({ hold: false, uid: 'a', requestedAt: 90 });
    hold.setAccount('a', null);
    expect(hold.isActive()).toBe(false);
  });

  test('start recording ends pending for good', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.setAccount('a', null);
    expect(hold.release()).toBe(true);
    expect(hold.isActive()).toBe(false);
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 200 })).toBe(false);
  });

  test('a stored hold is still released by a false snapshot', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.setAccount('a', { until: null });
    expect(hold.applySnapshot({ hold: false, uid: 'a', requestedAt: 50 })).toBe(false);
  });

  test('a new signed-in account drops the previous one\'s hold', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.setAccount('a');
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    expect(hold.setAccount('b', null)).toBe(true);
    // b waits for its own settings; a's hold is gone.
    expect(hold.isPending()).toBe(true);
    expect(hold.wasHeldThisSession()).toBe(false);
    hold.applySnapshot({ hold: false, uid: 'b', requestedAt: 96 });
    expect(hold.isActive()).toBe(false);
    // A late answer for the previous account does not hold the new one.
    expect(hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 95 })).toBe(false);
    expect(hold.getAccountUid()).toBe('b');
  });

  test('the same account signing in again keeps its release', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.setAccount('a');
    hold.applySnapshot({ hold: true, uid: 'a', requestedAt: 90 });
    hold.release();
    expect(hold.setAccount('a', { until: null })).toBe(false);
    expect(hold.isActive()).toBe(false);
  });

  test('a sign-out snapshot with no account does not stop the next account\'s stored hold', () => {
    const hold = createOnboardingHold({ now: () => 100 });
    hold.reset();
    hold.applySnapshot({ hold: false, uid: null, requestedAt: 50 });
    hold.setAccount('b', { until: 10_000 });
    expect(hold.isActive()).toBe(true);
    expect(hold.expiresAt()).toBe(10_000);
  });

  test('one immediate capture per account session', () => {
    const hold = createOnboardingHold();
    hold.setAccount('a');
    expect(hold.takeImmediateCapture()).toBe(true);
    expect(hold.takeImmediateCapture()).toBe(false);
    // Same account again (token refresh): still taken.
    hold.setAccount('a');
    expect(hold.takeImmediateCapture()).toBe(false);
    // Another account finishing its own setup gets its own.
    hold.setAccount('b');
    expect(hold.takeImmediateCapture()).toBe(true);
  });

  test('the uid is read from an ID token, and anything else gives none', () => {
    expect(uidFromIdToken(idToken('u1'))).toBe('u1');
    expect(uidFromIdToken('token')).toBeNull();
    expect(uidFromIdToken('a.b.c')).toBeNull();
    expect(uidFromIdToken(null)).toBeNull();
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
  let holdChanges;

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
    holdChanges = jest.fn();
    state = await mainStateModule.initState({
      checkRecording,
      onOnboardingHoldChange: holdChanges,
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

  test('logout clears the hold and re-checks recording', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    checkRecording.mockClear();
    checkRecording.mockImplementation(() => {
      expect(state.isOnboardingHoldActive()).toBe(false);
    });
    sendIpc('logout');
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(checkRecording).toHaveBeenCalledWith('logout');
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

  test('start recording sticks: a later snapshot that still says true does not hold again', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    jest.advanceTimersByTime(500);
    expect(state.releaseOnboardingHold()).toBe(true);

    jest.advanceTimersByTime(60 * 1000);
    sendIpc('updateOnboardingHold', { hold: true, until: Date.now() + 3600 * 1000, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(state.wasOnboardingHeldThisSession()).toBe(true);
  });

  test('holdRecordingUntil releases on its own timer and re-checks recording', () => {
    const until = Date.now() + 10 * 60 * 1000;
    sendIpc('updateOnboardingHold', { hold: true, until, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(true);
    checkRecording.mockClear();

    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(checkRecording.mock.calls.map(([source]) => source)).toContain('onboarding-hold-expired');

    jest.advanceTimersByTime(1000);
    sendIpc('updateOnboardingHold', { hold: true, until, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
  });

  test('waking from sleep past holdRecordingUntil releases the hold', () => {
    const until = Date.now() + 60 * 1000;
    sendIpc('updateOnboardingHold', { hold: true, until, uid: 'u1', requestedAt: Date.now() });
    // Asleep: the clock moves, the timer does not fire.
    jest.setSystemTime(new Date(until + 1000));
    const resumeHandler = mocks.mockPowerMonitor.on.mock.calls.find(([event]) => event === 'resume')[1];
    checkRecording.mockClear();
    resumeHandler();
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
    expect(checkRecording).toHaveBeenCalledWith('power-resume');
  });

  test('the held account is stored as one record; an account never held writes nothing', () => {
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
    expect(mocks.mockStore.set.mock.calls.filter(([key]) => key === 'onboardingHold')).toHaveLength(0);

    const until = Date.now() + 3600 * 1000;
    sendIpc('updateOnboardingHold', { hold: true, until, uid: 'u1', requestedAt: Date.now() });
    expect(mocks.mockStore.store.onboardingHold).toEqual({ uid: 'u1', until });

    jest.advanceTimersByTime(10);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
  });

  test('a token for another account clears the hold before recording is adjusted', () => {
    sendIpc('login', idToken('u1'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(true);

    checkRecording.mockClear();
    checkRecording.mockImplementation(() => {
      // u1's hold is gone before recording is adjusted; u2 waits for its own settings.
      expect(state.isOnboardingHoldPending()).toBe(true);
    });
    sendIpc('login', idToken('u2'));
    expect(state.isOnboardingHoldPending()).toBe(true);
    expect(checkRecording).toHaveBeenCalledWith('login');
    checkRecording.mockImplementation(() => {});

    // The previous account's answer, still in flight, neither holds u2 nor
    // stands in for u2's own settings.
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldPending()).toBe(true);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u2', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
  });

  test('a refreshed token for another account clears the hold and re-checks recording', () => {
    sendIpc('login', idToken('u1'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    checkRecording.mockClear();
    sendIpc('token-refreshed', idToken('u2'));
    expect(state.isOnboardingHoldPending()).toBe(true);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u2', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(checkRecording).toHaveBeenCalledWith('onboarding-hold');
  });

  test('a new account signing in is held until its settings arrive, never stored, and records after 90 s without them', () => {
    sendIpc('login', idToken('fresh'));
    expect(state.isOnboardingHoldActive()).toBe(true);
    expect(state.getRecordingBlocker()).not.toBeNull();
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
    checkRecording.mockClear();

    jest.advanceTimersByTime(PENDING_HOLD_MS);
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(checkRecording).toHaveBeenCalledWith('onboarding-hold-pending-timeout');
  });

  test('waiting for settings hides nothing in the top bar; the server\'s hold does', () => {
    sendIpc('login', idToken('existing'));
    expect(state.isOnboardingHoldShown()).toBe(false);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'existing', requestedAt: Date.now() });
    expect(holdChanges).not.toHaveBeenCalled();

    sendIpc('login', idToken('fresh'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'fresh', requestedAt: Date.now() });
    expect(state.isOnboardingHoldShown()).toBe(true);
    expect(holdChanges.mock.calls.map(([held]) => held)).toEqual([true]);
  });

  test('a new account whose first snapshot holds it stays held, and is stored from then on', () => {
    sendIpc('login', idToken('fresh'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'fresh', requestedAt: Date.now() });
    expect(mocks.mockStore.store.onboardingHold).toEqual({ uid: 'fresh', until: null });
    jest.advanceTimersByTime(PENDING_HOLD_MS * 2);
    expect(state.isOnboardingHoldActive()).toBe(true);
  });

  test('logout forgets the stored hold', () => {
    sendIpc('login', idToken('u1'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(mocks.mockStore.store.onboardingHold).toBeDefined();
    sendIpc('logout');
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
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

  test('each change of the hold is reported once, however it ends', () => {
    const changes = () => holdChanges.mock.calls.map(([held]) => held);
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(changes()).toEqual([true]);

    // Released by start recording (the caller re-checks recording itself).
    state.releaseOnboardingHold();
    expect(changes()).toEqual([true, false]);

    // A different account's hold, ended by logout.
    sendIpc('login', idToken('u2'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u2', requestedAt: Date.now() });
    sendIpc('logout');
    expect(changes()).toEqual([true, false, true, false]);
  });

  test('an account that is never held reports nothing', () => {
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    sendIpc('updateOnboardingHold', { uid: 'u1', requestedAt: Date.now() });
    sendIpc('logout');
    expect(holdChanges).not.toHaveBeenCalled();
  });

  test('a held account does not record; without the hold nothing changes', () => {
    state.updateScreenCapturePermission(true);
    expect(state.getRecordingBlocker()).toBeNull();

    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(state.getRecordingBlocker()).toBe('onboarding-hold');

    state.releaseOnboardingHold();
    expect(state.getRecordingBlocker()).toBeNull();
  });

  test('every other reason not to record is named before the hold', () => {
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    state.updateScreenCapturePermission(false);
    expect(state.getRecordingBlocker()).toBe('screen-permission-missing');
    state.pauseRecording(60 * 60 * 1000, null);
    expect(state.getRecordingBlocker()).toBe('paused');
    state.updateUserStatus('inactive');
    expect(state.getRecordingBlocker()).toBe('account-inactive');
    sendIpc('logout');
    expect(state.getRecordingBlocker()).toBe('not-logged-in');
  });
});

describe('onboarding hold across launches', () => {
  let mocks;
  let mainStateModule;
  let state;
  let checkRecording;

  function sendIpc(channel, payload) {
    const handler = mocks.mockIpcMain.on.mock.calls.find((call) => call[0] === channel);
    handler[1]({ sender: { getOwnerBrowserWindow: () => null } }, payload);
  }

  async function launch(storeData = {}) {
    try { mainStateModule && mainStateModule.stopStateValidation(); } catch (_) {}
    jest.clearAllTimers();
    jest.resetModules();
    mocks = require('./mocks');
    Object.assign(mocks.mockStore.store, storeData, {
      userWorkdays: [0, 1, 2, 3, 4, 5, 6],
      userWorkhours: { start: '00:00', end: '23:59' }
    });
    mainStateModule = require('../main-state');
    checkRecording = jest.fn();
    state = await mainStateModule.initState({
      checkRecording,
      navigateToView: jest.fn(),
      mainWindow: { webContents: { send: jest.fn() }, show: jest.fn(), focus: jest.fn(), isDestroyed: () => false },
      overlayWindow: null
    });
  }

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-11T12:00:00'));
  });

  afterEach(() => {
    try { mainStateModule.stopStateValidation(); } catch (_) {}
    try { state.cleanupOnQuit(); } catch (_) {}
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('an account held when the app closed starts held, before recording is adjusted at sign-in', async () => {
    await launch();
    sendIpc('login', idToken('u1'));
    sendIpc('updateOnboardingHold', { hold: true, until: Date.now() + 3600 * 1000, uid: 'u1', requestedAt: Date.now() });
    const saved = JSON.parse(JSON.stringify(mocks.mockStore.store));

    await launch(saved);
    checkRecording.mockImplementation((source) => {
      if (source === 'login') expect(state.isOnboardingHoldActive()).toBe(true);
    });
    expect(state.isOnboardingHoldActive()).toBe(false);
    sendIpc('login', idToken('u1'));
    expect(state.isOnboardingHoldActive()).toBe(true);
    expect(checkRecording).toHaveBeenCalledWith('login');
    expect(state.wasOnboardingHeldThisSession()).toBe(true);
  });

  test('another account signing in on the same machine is not held by it', async () => {
    await launch({ onboardingHold: { uid: 'u1', until: null } });
    sendIpc('login', idToken('u2'));
    // u2 only waits for its own settings, which decide.
    expect(state.isOnboardingHoldPending()).toBe(true);
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u2', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    // u2 is not held, so u1's record is left for u1.
    expect(mocks.mockStore.store.onboardingHold).toEqual({ uid: 'u1', until: null });
  });

  test('restarted offline mid-setup after the privacy step: records within 90 s without settings', async () => {
    // The privacy step released the hold, so nothing was stored for u1.
    await launch();
    sendIpc('login', idToken('u1'));
    expect(state.isOnboardingHoldActive()).toBe(true);
    jest.advanceTimersByTime(PENDING_HOLD_MS);
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(checkRecording).toHaveBeenCalledWith('onboarding-hold-pending-timeout');
  });

  test('an existing account (nothing stored) starts unheld and nothing is written', async () => {
    await launch();
    sendIpc('login', idToken('existing'));
    sendIpc('updateOnboardingHold', { hold: false, uid: 'existing', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(mocks.mockStore.set.mock.calls.filter(([key]) => key === 'onboardingHold')).toHaveLength(0);
  });

  test('a stored hold whose window passed while the app was closed does not hold', async () => {
    await launch({ onboardingHold: { uid: 'u1', until: Date.now() - 1 } });
    sendIpc('login', idToken('u1'));
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
  });

  test('a stored hold is still released by the first false snapshot', async () => {
    await launch({ onboardingHold: { uid: 'u1', until: null } });
    sendIpc('login', idToken('u1'));
    sendIpc('updateOnboardingHold', { hold: false, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
  });

  test('a start-recording release sticks for the session, also past a stored hold', async () => {
    await launch({ onboardingHold: { uid: 'u1', until: null } });
    sendIpc('login', idToken('u1'));
    state.releaseOnboardingHold();
    expect(mocks.mockStore.store.onboardingHold).toBeUndefined();
    // A token refresh and a stale settings answer do not hold it again.
    sendIpc('token-refreshed', idToken('u1'));
    sendIpc('updateOnboardingHold', { hold: true, uid: 'u1', requestedAt: Date.now() });
    expect(state.isOnboardingHoldActive()).toBe(false);
  });

  test('the renderer\'s sign-out snapshot before login does not drop a stored hold', async () => {
    await launch();
    const until = Date.now() + 3600 * 1000;
    mocks.mockStore.store.onboardingHold = { uid: 'b', until };
    sendIpc('updateOnboardingHold', { hold: false, uid: null, requestedAt: Date.now() });
    sendIpc('login', idToken('b'));
    expect(state.isOnboardingHoldActive()).toBe(true);
    expect(mocks.mockStore.store.onboardingHold).toEqual({ uid: 'b', until });
  });

  test('the per-account map from earlier builds is ignored and removed', async () => {
    await launch({ onboardingHoldByUid: { u1: { held: true, until: null } } });
    expect(mocks.mockStore.store.onboardingHoldByUid).toBeUndefined();
    sendIpc('login', idToken('u1'));
    expect(state.isOnboardingHoldPending()).toBe(true);
  });
});

describe('main.js follows the hold', () => {
  function adjustRecording({ blocker, capturing }) {
    const calls = [];
    const { sandbox } = loadMainJs({ functions: ['checkAndAdjustRecording'] }, {
      stateManager: {
        isAuthenticated: () => true,
        hasValidAccess: () => true,
        isOnboardingHoldActive: () => blocker === 'onboarding-hold',
        getRecordingBlocker: () => blocker
      },
      isCapturing: () => capturing,
      startRecording: () => calls.push('start'),
      stopRecording: () => calls.push('stop'),
      reconcileScreenPermissionFromTCC: () => {},
      maybeScheduleHeartbeatPermissionSample: () => {},
      notifyOnboardingHoldState: () => {},
      recordSignal: () => {},
      updateTrayIcon: () => {},
      sendOverlayState: () => {},
      refreshMenus: () => {},
      lastRecordingAdjustAt: 0,
      hasShownInactiveBanner: false,
      mainWindow: null
    });
    sandbox.checkAndAdjustRecording('test');
    return calls;
  }

  test('a held account stops recording and does not start it', () => {
    expect(adjustRecording({ blocker: 'onboarding-hold', capturing: true })).toEqual(['stop']);
    expect(adjustRecording({ blocker: 'onboarding-hold', capturing: false })).toEqual([]);
  });

  test('without a hold recording starts and stops as before', () => {
    expect(adjustRecording({ blocker: null, capturing: false })).toEqual(['start']);
    expect(adjustRecording({ blocker: null, capturing: true })).toEqual([]);
    expect(adjustRecording({ blocker: 'paused', capturing: true })).toEqual(['stop']);
  });

  function trayLabel({ held, paused = false, pending = false }) {
    const { sandbox } = loadMainJs({ functions: ['getTrayStatus'] }, {
      stateManager: {
        isAuthenticated: () => true,
        isPaused: () => paused,
        hasScreenCapturePermission: () => true,
        hasWindowsPermission: () => true,
        hasValidAccess: () => true,
        isSystemIdle: () => false,
        isOnboardingHoldActive: () => held,
        isOnboardingHoldPending: () => pending
      }
    });
    return sandbox.getTrayStatus(false).label;
  }

  test('the tray says what is needed while held, and nothing new otherwise', () => {
    expect(trayLabel({ held: true })).toBe('Finish setup to record');
    expect(trayLabel({ held: true, pending: true })).toBe('Loading settings');
    expect(trayLabel({ held: true, paused: true })).toBe('Paused');
    expect(trayLabel({ held: false })).toBe('Not Recording');
  });
});

describe('the renderer forwards the hold', () => {
  test('only an explicit true is sent, through an allowlisted channel', () => {
    // settings.js runs in the window (Firebase, DOM); its snapshot line is checked as text.
    const settings = fs.readFileSync(path.join(ROOT, 'src', 'settings.js'), 'utf8');
    expect(settings).toContain('hold: settings?.onboarding?.holdRecording === true');
    const { exposed, ipcRenderer } = loadPreload('src-main/preload.js');
    exposed.electronAPI.send('updateOnboardingHold', { hold: true });
    expect(ipcRenderer.sent).toEqual([['updateOnboardingHold', { hold: true }]]);
  });
});
