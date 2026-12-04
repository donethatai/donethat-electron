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
  // hold: a new account at the setup flow's privacy step.
  function startRecordingHandler({ blocker = null, uid = 'new-user' } = {}) {
    const hold = createOnboardingHold();
    hold.applySnapshot({ hold: true, uid: 'new-user', requestedAt: 1 });
    const env = { blocker, uid };
    const stateManager = {
      isOnboardingHoldActive: hold.isActive,
      wasOnboardingHeldThisSession: hold.wasHeldThisSession,
      releaseOnboardingHold: hold.release,
      takeOnboardingImmediateCapture: hold.takeImmediateCapture,
      getSignedInUid: () => env.uid,
      getRecordingBlocker: () => (hold.isActive() ? 'onboarding-hold' : env.blocker)
    };
    const { handlers } = loadMainJs({
      functions: ['cancelOnboardingImmediateCapture', 'scheduleOnboardingImmediateCapture'],
      ipc: ['onboarding:start-recording']
    }, {
      stateManager,
      ONBOARDING_CAPTURE_DELAY_MS: 3000,
      onboardingCaptureTimer: null,
      setTimeout,
      clearTimeout,
      log: { info() {}, warn() {} },
      // What main.js does once nothing blocks recording any more.
      checkAndAdjustRecording: () => {
        if (!hold.isActive() && !env.blocker && !capture.isCapturing()) capture.startCaptureInterval();
      },
      isCapturing: capture.isCapturing,
      captureNow: capture.captureNow
    });
    return { startRecording: handlers['onboarding:start-recording'], env };
  }

  test('start recording from the setup flow captures once, 3 seconds after the click', async () => {
    const { startRecording } = startRecordingHandler();
    expect(startRecording()).toEqual({ ok: true, captureStarted: true, captureDelayMs: 3000 });
    jest.advanceTimersByTime(2999);
    await Promise.resolve();
    expect(screenshotCalls).toBe(0);
    jest.advanceTimersByTime(1);
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);

    releaseScreenshot();
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    // Sent again at Finish: harmless, no second capture.
    expect(startRecording()).toEqual({ ok: true, captureStarted: false });
    jest.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(screenshotCalls).toBe(1);
  });

  test.each([
    ['a pause', (env) => { env.blocker = 'paused'; }],
    ['a sign-out', (env) => { env.blocker = 'not-logged-in'; env.uid = null; }],
    ['another account signing in', (env) => { env.uid = 'someone-else'; }]
  ])('%s during the 3 seconds cancels the capture', async (_label, change) => {
    const { startRecording, env } = startRecordingHandler();
    expect(startRecording().captureStarted).toBe(true);
    jest.advanceTimersByTime(1000);
    change(env);
    jest.advanceTimersByTime(5000);
    await Promise.resolve();
    expect(screenshotCalls).toBe(0);
  });

  test('when something else blocks recording, nothing is captured and the reply says why', async () => {
    const { startRecording } = startRecordingHandler({ blocker: 'paused' });
    expect(startRecording()).toEqual({ ok: false, reason: 'paused' });
    jest.advanceTimersByTime(5000);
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
      scheduleOnboardingImmediateCapture: () => calls.push('capture')
    });
    expect(handlers['onboarding:start-recording']()).toEqual({ ok: true, captureStarted: false });
    expect(calls).toEqual([]);
  });

  test('a held account is released first, then recording is re-checked, then a capture is scheduled', () => {
    const calls = [];
    let held = true;
    const { handlers } = loadMainJs({ ipc: ['onboarding:start-recording'] }, {
      stateManager: {
        isOnboardingHoldActive: () => held,
        wasOnboardingHeldThisSession: () => true,
        releaseOnboardingHold: () => { held = false; calls.push('release'); },
        takeOnboardingImmediateCapture: () => true,
        getSignedInUid: () => 'u1',
        getRecordingBlocker: () => (held ? 'onboarding-hold' : null)
      },
      ONBOARDING_CAPTURE_DELAY_MS: 3000,
      checkAndAdjustRecording: (source) => calls.push(`adjust:${source}:${held ? 'held' : 'released'}`),
      isCapturing: () => true,
      scheduleOnboardingImmediateCapture: (uid) => calls.push(`capture:${uid}`)
    });
    expect(handlers['onboarding:start-recording']()).toEqual({ ok: true, captureStarted: true, captureDelayMs: 3000 });
    expect(calls).toEqual(['release', 'adjust:onboarding-start:released', 'capture:u1']);
  });

  test('an account still waiting for its first settings is released and recorded too', () => {
    const hold = createOnboardingHold({ now: () => 1000 });
    hold.setAccount('new-user', null);
    expect(hold.isPending()).toBe(true);
    const calls = [];
    const { handlers } = loadMainJs({ ipc: ['onboarding:start-recording'] }, {
      stateManager: {
        isOnboardingHoldActive: hold.isActive,
        wasOnboardingHeldThisSession: hold.wasHeldThisSession,
        releaseOnboardingHold: hold.release,
        takeOnboardingImmediateCapture: hold.takeImmediateCapture,
        getSignedInUid: () => 'new-user',
        getRecordingBlocker: () => (hold.isActive() ? 'onboarding-hold' : null)
      },
      ONBOARDING_CAPTURE_DELAY_MS: 3000,
      checkAndAdjustRecording: () => calls.push('adjust'),
      isCapturing: () => true,
      scheduleOnboardingImmediateCapture: () => calls.push('capture')
    });
    expect(handlers['onboarding:start-recording']().ok).toBe(true);
    expect(hold.isActive()).toBe(false);
    // The server's own true, arriving afterwards, does not hold it again.
    hold.applySnapshot({ hold: true, uid: 'new-user', requestedAt: 900 });
    expect(hold.isActive()).toBe(false);
    expect(calls).toEqual(['adjust', 'capture']);
  });
});

describe('sign-out in main.js', () => {
  test('cancels a pending setup capture, drops capture state and clears the web app\'s session', async () => {
    jest.useFakeTimers();
    const calls = [];
    const cleared = [];
    const pendingCapture = setTimeout(() => calls.push('captured'), 3000);
    const { handlers } = loadMainJs({
      functions: ['cancelOnboardingImmediateCapture', 'clearPortalWebSession'],
      ipc: ['logout']
    }, {
      onboardingCaptureTimer: pendingCapture,
      setTimeout,
      clearTimeout,
      Promise,
      log: { info() {}, warn() {} },
      TRUSTED_PORTAL_ORIGIN: 'https://app.donethat.ai',
      session: {
        fromPartition: (partition) => ({
          clearStorageData: async (options) => { cleared.push([partition, options]); }
        })
      },
      clearAccountCaptureState: () => calls.push('capture-state'),
      overlayWindow: null,
      mainWindow: null
    });

    handlers.logout();
    jest.advanceTimersByTime(5000);
    jest.useRealTimers();

    expect(calls).toEqual(['capture-state']);
    expect(cleared).toEqual([
      ['persist:donethat', { origin: 'https://app.donethat.ai' }],
      ['persist:donethat', { storages: ['cookies'] }]
    ]);
  });
});
