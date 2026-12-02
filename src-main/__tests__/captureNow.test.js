/**
 * Finishing setup in the web app captures once right away instead of after the
 * usual first-cycle delay. That must never produce a second, overlapping cycle.
 */

const { createCaptureNow, CAPTURE_NOW_COOLDOWN_MS } = require('../captureNow');

describe('createCaptureNow guard', () => {
  function setup({ capturing = true } = {}) {
    let clock = 1000;
    let inFlight = false;
    const runCycle = jest.fn(() => {
      inFlight = true;
      return new Promise(() => {});
    });
    const cancelInitialDelay = jest.fn();
    const captureNow = createCaptureNow({
      isCapturing: () => capturing,
      isCycleInFlight: () => inFlight,
      runCycle,
      cancelInitialDelay,
      now: () => clock
    });
    return {
      captureNow,
      runCycle,
      cancelInitialDelay,
      finishCycle: () => { inFlight = false; },
      advance: (ms) => { clock += ms; }
    };
  }

  test('does nothing while recording is off', () => {
    const t = setup({ capturing: false });
    expect(t.captureNow()).toEqual({ started: false, reason: 'not-recording' });
    expect(t.runCycle).not.toHaveBeenCalled();
    expect(t.cancelInitialDelay).not.toHaveBeenCalled();
  });

  test('runs one cycle and drops the pending first-cycle delay', () => {
    const t = setup();
    expect(t.captureNow()).toEqual({ started: true });
    expect(t.runCycle).toHaveBeenCalledTimes(1);
    expect(t.cancelInitialDelay).toHaveBeenCalledTimes(1);
  });

  test('never starts a second cycle while one is running', () => {
    const t = setup();
    t.captureNow();
    t.advance(CAPTURE_NOW_COOLDOWN_MS * 2);
    expect(t.captureNow()).toEqual({ started: false, reason: 'cycle-in-flight' });
    expect(t.runCycle).toHaveBeenCalledTimes(1);
  });

  test('repeated clicks inside the cooldown start nothing more', () => {
    const t = setup();
    t.captureNow();
    t.finishCycle();
    t.advance(1000);
    expect(t.captureNow()).toEqual({ started: false, reason: 'cooldown' });
    t.advance(CAPTURE_NOW_COOLDOWN_MS);
    expect(t.captureNow()).toEqual({ started: true });
    expect(t.runCycle).toHaveBeenCalledTimes(2);
  });

  test('a cycle that throws synchronously is contained', () => {
    const captureNow = createCaptureNow({
      isCapturing: () => true,
      isCycleInFlight: () => false,
      runCycle: () => Promise.reject(new Error('boom')),
      cancelInitialDelay: () => {}
    });
    expect(captureNow()).toEqual({ started: true });
  });
});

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

  test('captures now, never overlaps, and the first-cycle delay no longer fires', async () => {
    capture.startCaptureInterval();
    expect(capture.captureNow()).toEqual({ started: true });
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);

    // A second request while that cycle runs.
    jest.advanceTimersByTime(CAPTURE_NOW_COOLDOWN_MS + 1);
    expect(capture.captureNow()).toEqual({ started: false, reason: 'cycle-in-flight' });

    // The 60 s first-cycle timer was cancelled: had it fired, it would have
    // run into the cycle still in flight and been counted as an overlap.
    jest.advanceTimersByTime(60 * 1000);
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);
    expect(require('../telemetry').recordCaptureCycleSkippedOverlap).not.toHaveBeenCalled();
    expect(capture.isCapturing()).toBe(true);
  });
});
