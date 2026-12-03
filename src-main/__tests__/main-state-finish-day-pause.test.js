// Import mocks FIRST before anything else
require('./mocks');

// Rebound by loadFreshModules().
let mocks = require('./mocks');
let telemetry;
let recordSignalSpy;

// Finish day pauses while the summary is drafted and reviewed. A submitted
// summary keeps that pause; leaving the review without a submit while the app
// runs undoes it, but never a pause the user or work hours set in the meantime.
// The hold lives in memory only, so signing out and the next app start (quit,
// crash, update) leave the pause as it is: a relaunch never resumes recording
// by itself.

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

async function startState() {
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
}

// Fresh modules, as in a new process: no pause or hold left from earlier tests.
function loadFreshModules() {
  jest.resetModules();
  mocks = require('./mocks');
  telemetry = require('../telemetry');
  recordSignalSpy = jest.spyOn(telemetry, 'recordSignal');
  mainStateModule = require('../main-state');
}

async function initAt(isoLocal, workhours = { start: '00:00', end: '23:59' }) {
  if (mainStateModule && mainStateModule.stopStateValidation) {
    try { mainStateModule.stopStateValidation(); } catch (_) {}
  }
  loadFreshModules();
  jest.setSystemTime(new Date(isoLocal));

  mocks.mockStore.set('userWorkdays', [0, 1, 2, 3, 4, 5, 6]);
  mocks.mockStore.set('userWorkhours', workhours);

  await startState();
}

// A new process on the same store. { quit: true } runs the quit cleanup
// first; without it the old process just stops, as in a crash.
async function restartApp({ quit = false } = {}) {
  const now = Date.now();
  if (quit) state.cleanupOnQuit();
  try { mainStateModule.stopStateValidation(); } catch (_) {}
  jest.clearAllTimers();
  const storeData = JSON.parse(JSON.stringify(mocks.mockStore.store));

  loadFreshModules();
  // Stopping the old process can move the fake clock; keep the time it had.
  jest.setSystemTime(now);
  Object.assign(mocks.mockStore.store, storeData);

  await startState();
}

function restoreSignals() {
  return recordSignalSpy.mock.calls
    .filter(([name]) => name === 'finish_day_pause_restore')
    .map(([, fields]) => fields);
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  try { mainStateModule && mainStateModule.stopStateValidation(); } catch (_) {}
  try { state && state.cleanupOnQuit && state.cleanupOnQuit(); } catch (_) {}
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('Finish day pause', () => {
  test('cancelling the review resumes recording', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    expect(state.isPaused()).toBe(true);

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(false);
  });

  test('a submitted summary keeps the pause', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    sendIpc('summarySubmitted', { lastSummaryPeriodEnd: Date.now() });

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
  });

  test('a pause the user sets during the review is kept', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    state.pauseForToday(null);

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
  });

  test('a pause without the Finish day source is never undone', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow');

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
  });

  test('a pause that already lasts the day is left alone, and a cancel keeps it', async () => {
    await initAt('2026-11-11T12:00:00');
    state.pauseForToday(null);
    const savedPause = { ...mocks.mockStore.store.pauseState };

    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    expect(mocks.mockStore.store.pauseState).toEqual(savedPause);

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
    expect(mocks.mockStore.store.pauseState).toEqual(savedPause);
  });

  test('a shorter pause is extended for the review and comes back on cancel', async () => {
    await initAt('2026-11-11T12:00:00');
    state.pauseRecording(60 * 60 * 1000, null);
    const savedPause = { ...mocks.mockStore.store.pauseState };

    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    expect(mocks.mockStore.store.pauseState.reason).toBe('pause-today');
    expect(mocks.mockStore.store.pauseState.endTime).toBeGreaterThan(savedPause.endTime);

    jest.advanceTimersByTime(5 * 60 * 1000);
    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
    expect(mocks.mockStore.store.pauseState).toEqual(savedPause);

    // The hour then ends as it would have.
    jest.advanceTimersByTime(55 * 60 * 1000);
    expect(state.isPaused()).toBe(false);
  });

  test('a shorter pause and a submit: paused until the day ends', async () => {
    await initAt('2026-11-11T12:00:00');
    state.pauseRecording(60 * 60 * 1000, null);
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    sendIpc('summarySubmitted', { lastSummaryPeriodEnd: Date.now() });

    jest.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(state.isPaused()).toBe(true);
    expect(mocks.mockStore.store.pauseState.reason).toBe('pause-today');
  });

  test('a short pause that runs out during the review: the review stays paused, a cancel resumes', async () => {
    await initAt('2026-11-11T12:00:00');
    state.pauseRecording(5 * 60 * 1000, null);
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });

    jest.advanceTimersByTime(10 * 60 * 1000);
    expect(state.isPaused()).toBe(true);

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(false);
  });

  test('a submit without the draft\'s period end does not pause', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('summarySubmitted', { timestamp: Date.now(), lastSummaryPeriodEnd: null });
    expect(state.isPaused()).toBe(false);
    sendIpc('summarySubmitted', { timestamp: Date.now() });
    expect(state.isPaused()).toBe(false);
  });

  test('a submit that lands after sign-out leaves no pause for the next user', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    sendIpc('logout');
    sendIpc('summarySubmitted', { timestamp: Date.now(), lastSummaryPeriodEnd: null });
    expect(state.isPaused()).toBe(false);
    expect(mocks.mockStore.store.pauseState).toBeUndefined();
  });

  test('a review left open past the day end does not pause the new day on submit', async () => {
    await initAt('2026-11-11T18:00:00');
    const draftEnd = Date.now() - 60 * 1000;
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });

    // Overnight: the Finish Day pause ends with the day and recording resumes.
    jest.advanceTimersByTime(15 * 60 * 60 * 1000);
    expect(state.isPaused()).toBe(false);

    sendIpc('summarySubmitted', { lastSummaryPeriodEnd: draftEnd });
    expect(state.isPaused()).toBe(false);
  });

  test('a restore with no Finish day run open changes nothing', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(false);

    state.pauseRecording(60 * 60 * 1000, null);
    checkRecording.mockClear();
    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
    expect(checkRecording).not.toHaveBeenCalled();
    expect(restoreSignals()).toEqual([]);
  });

  test('submitting pauses for the rest of the day even if the review pause was undone', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    // e.g. Setup opened while the draft was generated.
    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(false);

    sendIpc('summarySubmitted', { lastSummaryPeriodEnd: Date.now() });
    expect(state.isPaused()).toBe(true);
    expect(mocks.mockStore.store.pauseState.reason).toBe('pause-today');
  });

  test('outside work hours, a manual resume is restored too', async () => {
    await initAt('2026-11-11T20:00:00', { start: '09:00', end: '17:00' });
    // The user resumed outside work hours: recording runs on a manual override.
    state.recordingStarted(null);
    expect(state.isPaused()).toBe(false);

    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    expect(state.isPaused()).toBe(true);

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(false);
  });

  test('when work hours ended during the review, the work-hours pause applies', async () => {
    await initAt('2026-11-11T16:55:00', { start: '09:00', end: '17:00' });
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    jest.setSystemTime(new Date('2026-11-11T17:10:00'));

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(true);
  });
});

describe('Finish day pause across restarts and sign-out', () => {
  test('only the pause is saved, never the hold', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    expect(Object.keys(mocks.mockStore.store.pauseState).sort()).toEqual(['endTime', 'reason']);
    expect(mocks.mockStore.store.pauseState.reason).toBe('pause-today');
  });

  test('a crash during the review: the next start keeps the pause until the day ends', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    const pausedUntil = mocks.mockStore.store.pauseState.endTime;

    await restartApp();

    expect(state.isPaused()).toBe(true);
    expect(mocks.mockStore.store.pauseState).toEqual({ endTime: pausedUntil, reason: 'pause-today' });
    expect(restoreSignals()).toEqual([]);
  });

  test('after a restart, a late restore or a dashboard load cannot undo the pause', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });

    await restartApp({ quit: true });
    sendIpc('finishDay:restorePause', { source: 'dashboard-init' });
    sendIpc('finishDay:restorePause');

    expect(state.isPaused()).toBe(true);
  });

  test('a quit during the review outside work hours keeps the pause and the old override is not restored', async () => {
    await initAt('2026-11-11T20:00:00', { start: '09:00', end: '17:00' });
    state.recordingStarted(null);
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    expect(state.isPaused()).toBe(true);

    await restartApp({ quit: true });

    expect(state.isPaused()).toBe(true);
    sendIpc('finishDay:restorePause', { source: 'dashboard-init' });
    expect(state.isPaused()).toBe(true);
  });

  test('the pause a restart kept ends with the day, as before', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    await restartApp({ quit: true });

    jest.setSystemTime(new Date('2026-11-12T10:00:00'));
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(state.isPaused()).toBe(false);
  });

  test('a submitted summary stays paused after a restart', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    sendIpc('summarySubmitted', { lastSummaryPeriodEnd: Date.now() });

    await restartApp({ quit: true });

    expect(state.isPaused()).toBe(true);
    expect(restoreSignals()).toEqual([]);
  });

  test('a pause the user set after the click is kept after a restart', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    state.pauseRecording(60 * 60 * 1000, null);

    await restartApp({ quit: true });

    expect(state.isPaused()).toBe(true);
  });

  test('waking from sleep during the review keeps the pause', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });

    mainStateModule.resume();
    expect(state.isPaused()).toBe(true);

    sendIpc('finishDay:restorePause');
    expect(state.isPaused()).toBe(false);
  });

  test('a reloaded dashboard undoes the hold of the review it lost', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });

    sendIpc('finishDay:restorePause', { source: 'dashboard-init' });

    expect(state.isPaused()).toBe(false);
    expect(restoreSignals()).toEqual([{ restored: true, source: 'dashboard-init' }]);
  });

  test('a dashboard load without a hold changes nothing', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow');
    checkRecording.mockClear();

    sendIpc('finishDay:restorePause', { source: 'dashboard-init' });

    expect(state.isPaused()).toBe(true);
    expect(checkRecording).not.toHaveBeenCalled();
    expect(restoreSignals()).toEqual([]);
  });

  test('signing out drops the hold without resuming recording', async () => {
    await initAt('2026-11-11T12:00:00');
    sendIpc('pauseUntilTomorrow', { source: 'finish-day' });
    checkRecording.mockClear();

    sendIpc('logout');
    expect(mocks.mockStore.store.pauseState).toBeUndefined();
    expect(checkRecording.mock.calls.map(([reason]) => reason)).toEqual(['logout']);

    // A late restore and the next start find nothing to undo.
    sendIpc('finishDay:restorePause');
    await restartApp();
    expect(restoreSignals()).toEqual([]);
    expect(mocks.mockStore.store.manualOverrideWorkHours).toBeUndefined();
  });
});
