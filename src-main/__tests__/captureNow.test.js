/**
 * Finishing setup in the web app captures once right away instead of after the
 * usual first-cycle delay. That must never produce a second, overlapping cycle,
 * and a repeated "start recording" must not capture again.
 */

const { loadMainJs } = require('./main-js-sandbox');
const { createOnboardingHold } = require('../onboardingHold');

describe('captureNow in the capture scheduler', () => {
  let capture;
  let screenshotCalls;
  let releaseScreenshot;

  beforeEach(() => {
    jest.resetModules();
    jest.useFakeTimers();
    screenshotCalls = 0;
    releaseScreenshot = null;

    jest.doMock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
    jest.doMock('electron', () => ({
      ipcMain: { on: jest.fn(), handle: jest.fn() },
      powerMonitor: { getSystemIdleTime: () => 0, on: jest.fn() },
      shell: { openExternal: jest.fn() },
      app: { on: jest.fn(), removeListener: jest.fn(), getPath: () => '/tmp' },
      dialog: { showMessageBox: jest.fn() },
      systemPreferences: { getMediaAccessStatus: jest.fn(() => 'granted'), isTrustedAccessibilityClient: jest.fn(() => true) },
      nativeImage: { createFromDataURL: jest.fn(() => ({})) },
      desktopCapturer: { getSources: jest.fn(async () => []) },
      screen: { getAllDisplays: jest.fn(() => []) }
    }));
    jest.doMock('electron-store', () => ({
      __esModule: true,
      default: jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() }))
    }));
    jest.doMock('../imageDiff', () => ({ applyImageDiffBoundingBoxes: jest.fn() }));
    jest.doMock('../processLocal', () => ({
      isLocalProcessingAvailable: jest.fn(async () => false),
      getLocalProvider: jest.fn(async () => null),
      processDataLocally: jest.fn()
    }));
    jest.doMock('get-windows', () => ({ activeWindow: jest.fn(async () => null), openWindows: jest.fn(async () => []) }));
    jest.doMock('../captureNetworks', () => ({
      collectNetworkFingerprint: jest.fn(),
      requestLocationPermission: jest.fn(),
      checkLocationPermission: jest.fn(),
      getLastAuthorization: jest.fn(() => 'unknown')
    }));
    jest.doMock('../captureWindows', () => ({
      isTracking: () => true,
      stopTracking: jest.fn(),
      startTracking: jest.fn(),
      getAllVisibleWindows: jest.fn(async () => [])
    }));
    jest.doMock('../captureScreenshots', () => ({
      // Blocks until the test lets it go, so the cycle stays in flight.
      captureScreenshotDetailed: jest.fn(() => {
        screenshotCalls += 1;
        return new Promise((resolve) => { releaseScreenshot = () => resolve([]); });
      }),
      getPreviousScreenshots: jest.fn(() => null),
      saveCurrentScreenshot: jest.fn(),
      scaleScreenshotToPreviousSize: jest.fn(),
      checkScreenCapturePermission: jest.fn(async () => true),
      getMacScreenAccessStatus: jest.fn(() => null),
      PREVIOUS_SCREENSHOT_SCALE_FACTOR: 1
    }));
    jest.doMock('../telemetry', () => ({
      beginCycle: jest.fn(),
      endCycle: jest.fn(() => ({ cycleId: 1 })),
      consumeCompletedCycleTelemetry: jest.fn(() => null),
      requeueCompletedCycleTelemetry: jest.fn(),
      recordCyclePhaseDuration: jest.fn(),
      recordPermissionCheck: jest.fn(),
      recordCaptureCycleSkippedOverlap: jest.fn(),
      recordSignal: jest.fn(),
      recordLog: jest.fn(),
      recordAudioRestart: jest.fn(),
      recordAudioConversion: jest.fn(),
      recordActiveWindowProbeTimeout: jest.fn(),
      recordWindowHelperRun: jest.fn(),
      recordWindowHelperInFlight: jest.fn()
    }));

    capture = require('../capture');
    capture.setCaptureInterval(5);
    const mainWindow = {
      isDestroyed: () => false,
      once: jest.fn(),
      removeListener: jest.fn(),
      webContents: { send: jest.fn(), executeJavaScript: jest.fn(async () => false) }
    };
    capture.initCapture(mainWindow, jest.fn(), () => 'token', () => false, { updateLocationPermission: jest.fn() });
  });

  afterEach(() => {
    try { capture.stopCaptureInterval(); } catch (_) {}
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  test('refuses when recording is off', () => {
    expect(capture.captureNow()).toEqual({ started: false, reason: 'not-recording' });
    expect(screenshotCalls).toBe(0);
  });

  test('captures now, and the first-cycle delay no longer fires', async () => {
    capture.startCaptureInterval();
    expect(capture.captureNow()).toEqual({ started: true });
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);

    // The 60 s first-cycle timer was cancelled: had it fired, it would have
    // run into the cycle still in flight and been counted as an overlap.
    jest.advanceTimersByTime(60 * 1000);
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);
    expect(require('../telemetry').recordCaptureCycleSkippedOverlap).not.toHaveBeenCalled();
    expect(capture.isCapturing()).toBe(true);
  });

  test('a request while a cycle runs does not start a second one', async () => {
    capture.startCaptureInterval();
    capture.captureNow();
    await Promise.resolve();
    capture.captureNow();
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);
    expect(require('../telemetry').recordCaptureCycleSkippedOverlap).toHaveBeenCalledTimes(1);
  });

  // main.js's start-recording handler with this capture scheduler and a real
  // hold: a new account finishing setup.
  function startRecordingHandler({ blocker = null } = {}) {
    const hold = createOnboardingHold();
    hold.applySnapshot({ hold: true, uid: 'new-user', requestedAt: 1 });
    const { handlers } = loadMainJs({ ipc: ['onboarding:start-recording'] }, {
      stateManager: {
        isOnboardingHoldActive: hold.isActive,
        wasOnboardingHeldThisSession: hold.wasHeldThisSession,
        releaseOnboardingHold: hold.release,
        takeOnboardingImmediateCapture: hold.takeImmediateCapture,
        getRecordingBlocker: () => (hold.isActive() ? 'onboarding-hold' : blocker)
      },
      // What main.js does once nothing blocks recording any more.
      checkAndAdjustRecording: () => {
        if (!hold.isActive() && !blocker && !capture.isCapturing()) capture.startCaptureInterval();
      },
      isCapturing: capture.isCapturing,
      captureNow: capture.captureNow
    });
    return handlers['onboarding:start-recording'];
  }

  test('start recording from the setup flow captures right away, once', async () => {
    const startRecording = startRecordingHandler();
    expect(startRecording()).toEqual({ ok: true, captureStarted: true });
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);

    releaseScreenshot();
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    expect(startRecording()).toEqual({ ok: true, captureStarted: false });
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);
  });

  test('when something else blocks recording, nothing is captured and the reply says why', async () => {
    const startRecording = startRecordingHandler({ blocker: 'paused' });
    expect(startRecording()).toEqual({ ok: false, reason: 'paused' });
    await Promise.resolve();
    expect(screenshotCalls).toBe(0);
  });
});

describe('start recording for an account that was never held', () => {
  test('answers ok and touches nothing', () => {
    const calls = [];
    const { handlers } = loadMainJs({ ipc: ['onboarding:start-recording'] }, {
      stateManager: {
        isOnboardingHoldActive: () => false,
        wasOnboardingHeldThisSession: () => false,
        releaseOnboardingHold: () => calls.push('release'),
        takeOnboardingImmediateCapture: () => true,
        getRecordingBlocker: () => null
      },
      checkAndAdjustRecording: () => calls.push('adjust'),
      isCapturing: () => true,
      captureNow: () => { calls.push('capture'); return { started: true }; }
    });
    expect(handlers['onboarding:start-recording']()).toEqual({ ok: true, captureStarted: false });
    expect(calls).toEqual([]);
  });

  test('a held account is released first, then recording is re-checked, then it captures', () => {
    const calls = [];
    let held = true;
    const { handlers } = loadMainJs({ ipc: ['onboarding:start-recording'] }, {
      stateManager: {
        isOnboardingHoldActive: () => held,
        wasOnboardingHeldThisSession: () => true,
        releaseOnboardingHold: () => { held = false; calls.push('release'); },
        takeOnboardingImmediateCapture: () => true,
        getRecordingBlocker: () => (held ? 'onboarding-hold' : null)
      },
      checkAndAdjustRecording: (source) => calls.push(`adjust:${source}:${held ? 'held' : 'released'}`),
      isCapturing: () => true,
      captureNow: () => { calls.push('capture'); return { started: true }; }
    });
    expect(handlers['onboarding:start-recording']()).toEqual({ ok: true, captureStarted: true });
    expect(calls).toEqual(['release', 'adjust:onboarding-start:released', 'capture']);
  });
});
