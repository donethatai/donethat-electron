// Import mocks FIRST before anything else
require('./mocks');

const { resetMocks, mockStore, mockIpcMain } = require('./mocks');

// Finish day pauses while the summary is drafted and reviewed. Only a submitted
// summary keeps that pause; leaving without one undoes it, but never a pause
// the user or work hours set in the meantime.

let mainStateModule;
let state;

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
  const handler = mockIpcMain.on.mock.calls.find((call) => call[0] === channel);
  if (!handler) throw new Error(`${channel} IPC handler was never registered`);
  handler[1](makeMockEvent(), payload);
}

async function initAt(isoLocal, workhours = { start: '00:00', end: '23:59' }) {
  jest.setSystemTime(new Date(isoLocal));
  resetMocks();
  if (mainStateModule && mainStateModule.stopStateValidation) {
    try { mainStateModule.stopStateValidation(); } catch (_) {}
  }
  if (!mainStateModule) mainStateModule = require('../main-state');

  mockStore.set('userWorkdays', [0, 1, 2, 3, 4, 5, 6]);
  mockStore.set('userWorkhours', workhours);

  state = await mainStateModule.initState({
    checkRecording: jest.fn(),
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
