const log = require('electron-log');
const {
  captureScreenshotDetailed,
  getPreviousScreenshots,
  saveCurrentScreenshot,
  clearPreviousScreenshots,
  scaleScreenshotToPreviousSize,
  checkScreenCapturePermission,
  getMacScreenAccessStatus,
  PREVIOUS_SCREENSHOT_SCALE_FACTOR
} = require('./captureScreenshots');
const { ipcMain, powerMonitor } = require('electron');
const { default: Store } = require('electron-store');
const { isLocalProcessingAvailable, getLocalProvider, processDataLocally } = require('./processLocal');
const { applyAppExclusionsToDetailedScreenshots } = require('./appExclusionMasking');
const { isMaskingRulesUnreadable } = require('./maskingRules');
const { applyImageDiffBoundingBoxes } = require('./imageDiff');
const { saveCaptureDump, appendCaptureDump } = require('./captureDump');
const { createUploadRetryQueue, describeSendError } = require('./uploadRetry');
const { uidFromIdToken } = require('./onboardingHold');
const {
  beginCycle,
  endCycle,
  consumeCompletedCycleTelemetry,
  requeueCompletedCycleTelemetry,
  clearCompletedCycleTelemetry,
  recordCyclePhaseDuration,
  recordPermissionCheck,
  recordCaptureCycleSkippedOverlap,
  recordSignal
} = require('./telemetry');

// Firebase URL constant
const FIREBASE_CAPTURE_URL = 'https://europe-west1-donethat.cloudfunctions.net/captureScreenshot';

// Import capture modules
const audioCapture = require('./captureAudio');
const windowsCapture = require('./captureWindows');
const networksCapture = require('./captureNetworks');
const { watchForPermissionReturn } = require('./permissionFocus');

// Variable to track the capture interval
let screenshotInterval = null;
let initialCaptureDelayTimer = null;
let captureIntervalMinutes; // Set in main
let reauthenticateCallback = null; // Store reauthenticate callback function
let mainWindowRef = null; // Store mainWindow reference
let stateManagerRef = null; // Store stateManager reference
let getIdTokenFunction = null; // Store the getIdToken function reference
let getClientTelemetryEnabledFunction = null;
let captureCycleInFlight = false;
// Identifies the cycle that currently owns the in-flight guard. A cycle that is
// abandoned keeps running - its send may still land - but loses ownership, so
// its late `finally` cannot clear a newer cycle's guard or end its telemetry.
let captureCycleGeneration = 0;
let captureCycleStartedAt = 0;
// A stalled cycle blocks every later one, so the guard cannot be held forever.
// Two intervals is well clear of a slow-but-healthy cycle (worst observed
// legitimate send is ~40s) while capping the damage at two lost ticks.
const CYCLE_STALL_DEADLINE_INTERVALS = 2;
const MIN_CYCLE_STALL_DEADLINE_MS = 10 * 60 * 1000;
const captureModuleStartedAt = Date.now();
let microphonePermissionFocusListener = null;
let systemAudioPermissionFocusListener = null;
const PENDING_PERMISSION_POST_RESTART_FOCUS_KEY = 'pendingPermissionPostRestartFocus';

const WINDOW_CACHE_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
let lastWindowCacheCleanupAt = 0;
const ALLOWED_CAPTURE_INTERVAL_MINUTES = new Set([1, 2, 3, 5, 6]);

function scheduleRepeatingCaptureInterval() {
  if (screenshotInterval) {
    clearInterval(screenshotInterval);
  }

  screenshotInterval = setInterval(() => {
    _runCaptureCycle().catch(error => {
      log.error('startCaptureInterval: Error during scheduled _runCaptureCycle execution:', error);
       // handleCaptureError should be called within _runCaptureCycle itself
    });
  }, captureIntervalMinutes * 60 * 1000);

  return screenshotInterval;
}

function markPermissionFocusOnNextLaunch(reason = 'system-audio-permission') {
  try {
    const store = new Store({ name: 'donethat-config' });
    store.set(PENDING_PERMISSION_POST_RESTART_FOCUS_KEY, {
      reason,
      createdAt: Date.now()
    });
  } catch (error) {
    log.warn('Failed to persist post-restart focus marker:', error?.message || error);
  }
}

const LOCATION_PERMISSION_RETURN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The single funnel every location result passes through, so cached state and
 * what the renderer was told can never disagree. The other permissions each
 * update state and send IPC from four or five places; this one does not.
 *
 * @param {{hasPermission: boolean, authorization: string, dataAvailable: boolean, ssidCount: number, reason: string|null}} result
 * @param {string} source
 */
function applyLocationPermissionResult(result, source) {
  stateManagerRef?.updateLocationPermission?.(result.hasPermission, result.authorization);

  if (mainWindowRef && !mainWindowRef.isDestroyed?.()) {
    try {
      mainWindowRef.webContents.send('locationPermission', { ...result, source });
    } catch (_) {}
  }
}

/**
 * Rechecks location access when the user comes back from System Settings.
 *
 * Given a longer leash than the other permissions: the CoreLocation row sits
 * several panes deep, so a user is more likely to still be looking for it.
 */
function watchForLocationPermissionReturn(mainWindow, networks) {
  watchForPermissionReturn('location', mainWindow, async () => {
    let recheck = { hasPermission: false, authorization: 'unavailable', dataAvailable: false, ssidCount: 0, reason: 'unavailable' };
    try {
      recheck = await probeLocationPermission('focus-recheck', () => networks.checkLocationPermission());
    } catch (error) {
      log.error('Error rechecking location permission:', error);
    }
    log.info('[networks] location permission recheck:', JSON.stringify(recheck));
    applyLocationPermissionResult(recheck, 'focus-recheck');

    // A grant settles it. So does a restriction: no amount of returning from
    // Settings will change an MDM policy, so re-arming would only burn probes.
    return recheck.hasPermission === true || recheck.authorization === 'restricted';
  }, { timeoutMs: LOCATION_PERMISSION_RETURN_TIMEOUT_MS });
}

function isValidImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return false;
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex < 0) return false;
  return dataUrl.slice(commaIndex + 1).trim().length > 0;
}

function isClientTelemetryEnabled() {
  if (typeof getClientTelemetryEnabledFunction !== 'function') {
    return true;
  }

  try {
    const enabled = getClientTelemetryEnabledFunction();
    return typeof enabled === 'boolean' ? enabled : true;
  } catch (error) {
    log.warn('Failed to read client telemetry setting, defaulting to enabled:', error?.message || error);
    return true;
  }
}


// Track input data settings
let inputDataSettings = {
  audio: false,
  windows: true,
  systemAudio: false,
  screen: true,
  location: false
};
let managedInputDataSettings = {
  audio: null,
  windows: null,
  systemAudio: null,
  screen: null,
  location: null
};
// Server-driven rollout, read from getUserSettings. Off means no scan, no
// helper, and — critically on macOS — no permission prompt for a feature that
// is disabled server-side anyway.
let locationFeatureEnabled = false;
let lastLoggedLocationGate = null;

/** Logs when Wi-Fi collection turns on or off for capture cycles, and why. */
function logLocationGateChange(toggleEnabled, featureEnabled) {
  const gate = `toggle=${toggleEnabled},feature=${featureEnabled}`;
  if (gate === lastLoggedLocationGate) return;
  lastLoggedLocationGate = gate;
  const active = toggleEnabled && featureEnabled;
  log.info(`[networks] location capture ${active ? 'active' : 'skipped'}: ${gate}`);
}

function isManagedValue(value) {
  return value !== null && value !== undefined;
}

function normalizeManagedInputState(value) {
  if (!isManagedValue(value)) return null;
  if (value === 'enabled' || value === 'optional' || value === 'disabled') {
    return value;
  }
  if (value === true) return 'enabled';
  if (value === false) return 'disabled';
  return null;
}

function isManagedInputStateForced(value) {
  return value === 'enabled' || value === 'disabled';
}

function stateToBool(value) {
  if (value === 'enabled') return true;
  if (value === 'disabled') return false;
  return null;
}

function applyManagedInputDataOverrides(managedInputData) {
  if (!managedInputData || typeof managedInputData !== 'object') {
    managedInputDataSettings = {
      audio: null,
      windows: null,
      systemAudio: null,
      screen: null,
      location: null
    };
    return;
  }

  managedInputDataSettings = {
    audio: normalizeManagedInputState(managedInputData.audio),
    windows: normalizeManagedInputState(managedInputData.windows),
    systemAudio: normalizeManagedInputState(managedInputData.systemAudio),
    screen: normalizeManagedInputState(managedInputData.screen),
    location: normalizeManagedInputState(managedInputData.location)
  };

  const enforced = {};
  if (isManagedInputStateForced(managedInputDataSettings.audio)) enforced.audio = stateToBool(managedInputDataSettings.audio);
  if (isManagedInputStateForced(managedInputDataSettings.windows)) enforced.windows = stateToBool(managedInputDataSettings.windows);
  if (isManagedInputStateForced(managedInputDataSettings.systemAudio)) enforced.systemAudio = stateToBool(managedInputDataSettings.systemAudio);
  if (isManagedInputStateForced(managedInputDataSettings.screen)) enforced.screen = stateToBool(managedInputDataSettings.screen);
  if (isManagedInputStateForced(managedInputDataSettings.location)) enforced.location = stateToBool(managedInputDataSettings.location);

  if (Object.keys(enforced).length > 0) {
    updateInputDataSettings(enforced);
  }
}

// Window tracking startup retry state (to avoid disabling on transient failures)
let windowStartRetryCount = 0;
const WINDOW_START_MAX_RETRIES = 5;
let windowStartRetryTimer = null;

const failureStreaks = {
  screen: 0,
  windows: 0,
  microphone: 0,
  systemAudio: 0,
  location: 0
};

const RUNTIME_ISSUE_THRESHOLDS = {
  screen: 4,
  windows: 6,
  microphone: 4,
  systemAudio: 4,
  // Higher than the rest: a location grant does not lapse mid-session, so a
  // streak this long means the grant really is gone rather than a slow helper.
  location: 6
};

/**
 * Authorizations that mean the grant is missing, as opposed to hardware states.
 * Like every other input, anything short of a grant counts — including a prompt
 * that was never answered.
 */
function isLocationPermissionMissing(authorization) {
  return authorization === 'denied' || authorization === 'restricted' || authorization === 'notDetermined';
}

function resetFailureStreak(feature) {
  if (Object.prototype.hasOwnProperty.call(failureStreaks, feature)) {
    failureStreaks[feature] = 0;
  }
}

function incrementFailureStreak(feature) {
  if (!Object.prototype.hasOwnProperty.call(failureStreaks, feature)) {
    return 0;
  }
  failureStreaks[feature] += 1;
  return failureStreaks[feature];
}

// Track disable screenshots in meetings setting


/**
 * Sets capture interval in minutes
 * @param {number} minutes Interval in minutes
 * @throws {Error} If invalid
 */
function setCaptureInterval(minutes) {
  if (!minutes || typeof minutes !== 'number' || minutes <= 0) {
    throw new Error('Capture interval must be a positive number of minutes');
  }
  if (captureIntervalMinutes === minutes) {
    return captureIntervalMinutes;
  }
  captureIntervalMinutes = minutes;
  
  // Update audio buffer duration if mainWindow exists
  if (mainWindowRef) {
    const bufferDurationMs = captureIntervalMinutes * 60 * 1000;
    mainWindowRef.webContents.executeJavaScript(
      `window.initAudioRecorder && window.initAudioRecorder({
        bufferDurationMs: ${bufferDurationMs}
      });`
    ).catch(error => {
      log.error('Error updating audio recorder buffer duration:', error);
      // Don't throw here as this is a post-initialization update
    });
  }

  if (screenshotInterval) {
    scheduleRepeatingCaptureInterval();
  }
  
  return captureIntervalMinutes;
}

/**
 * Helper function to start audio tracking
 * @returns {Promise<boolean>} Success status
 */
async function _startAudioTracking() {
  try {
    if (!mainWindowRef) {
      log.warn('Cannot start audio recording: No main window reference');
      handleCaptureError(
        new Error('No main window reference'), 
        'microphone', 
        {
          microphone: true,
          ...(inputDataSettings.systemAudio ? { systemAudio: true } : {})
        },
        false // Don't stop capturing; keep reporting runtime issues and retrying
      );
      return false;
    }
    
    // Start audio tracking with session detection (this will check permission once)
    const success = await audioCapture.startAudioTracking({
      bufferDurationMs: captureIntervalMinutes * 60 * 1000,
      systemAudio: !!inputDataSettings.systemAudio
    });
    
    if (!success) {
      handleCaptureError(
        new Error('Microphone permission not granted'),
        'microphone-permission',
        {
          microphone: true,
          ...(inputDataSettings.systemAudio ? { systemAudio: true } : {})
        },
        false
      );
      return false;
    }
    
    resetFailureStreak('microphone');
    if (inputDataSettings.systemAudio) {
      resetFailureStreak('systemAudio');
    }
    return true;
    
  } catch (error) {
    log.error('Error starting audio tracking:', error);
    
    // Use handleCaptureError with specific audio error
    handleCaptureError(
      error, 
      'microphone-error', 
      {
        microphone: true,
        ...(inputDataSettings.systemAudio ? { systemAudio: true } : {})
      },
      false // Don't stop capturing; keep reporting runtime issues and retrying
    );
    
    return false;
  }
}

async function probePermission(type, source, fn) {
  const startedAt = Date.now();
  try {
    const result = await fn();
    let outcome = 'unknown';
    if (result === true) outcome = 'granted';
    else if (result === false) outcome = 'denied';
    else if (result === null || result === undefined) outcome = 'skipped_busy';
    recordPermissionCheck(type, source, outcome, Date.now() - startedAt);
    return result;
  } catch (error) {
    recordPermissionCheck(type, source, 'error', Date.now() - startedAt);
    throw error;
  }
}

/**
 * Location's own probe wrapper. It answers with a record rather than a boolean,
 * because the grant and the data that grant produced are separate facts, so it
 * cannot share `probePermission` — classify on the grant, which is what a
 * "permission check" measures.
 */
async function probeLocationPermission(source, fn) {
  const startedAt = Date.now();
  try {
    const result = await fn();
    const outcome = result?.hasPermission === true ? 'granted' : 'denied';
    recordPermissionCheck('location', source, outcome, Date.now() - startedAt);
    return result;
  } catch (error) {
    recordPermissionCheck('location', source, 'error', Date.now() - startedAt);
    throw error;
  }
}

/**
 * Helper function to start window tracking
 * @returns {Promise<boolean>} Success status
 */
async function _startWindowTracking() {
  try {
    const trackingStarted = await windowsCapture.startTracking();
    if (!trackingStarted) {
      // Transient or denied permission. Preserve user's setting and retry with bounded backoff.
      if (windowStartRetryTimer) {
        clearTimeout(windowStartRetryTimer);
        windowStartRetryTimer = null;
      }
      if (!isCapturing() || !inputDataSettings.windows) {
        // Do not retry if capture stopped or user disabled windows
        windowStartRetryCount = 0;
        return false;
      }
      windowStartRetryCount = Math.min(windowStartRetryCount + 1, WINDOW_START_MAX_RETRIES);
      const delayMs = Math.min(1000 * Math.pow(2, windowStartRetryCount - 1), 30000);
      log.warn(`Window tracking did not start (permission missing or transient). Retry #${windowStartRetryCount} in ${delayMs}ms`);
      windowStartRetryTimer = setTimeout(() => {
        // Only retry if still capturing and windows setting enabled
        try {
          if (isCapturing() && inputDataSettings.windows) {
            _startWindowTracking();
          } else {
            windowStartRetryCount = 0;
          }
        } catch (_) {
          windowStartRetryCount = 0;
        }
      }, delayMs);
      return false;
    }
    
    // Success: reset retry state
    windowStartRetryCount = 0;
    resetFailureStreak('windows');
    return true;
  } catch (error) {
    log.error('Failed to start window tracking:', error);
    
    // Use handleCaptureError with specific windows error
    handleCaptureError(
      error, 
      'windows-error', 
      { windows: true },
      false // Don't stop capturing; keep reporting runtime issues and retrying
    );
    
    return false;
  }
}

/**
 * Updates input data settings
 * @param {Object} settings Settings with audio, windows flags
 * @returns {Object} Updated settings
 */
function updateInputDataSettings(settings) {
  if (settings && typeof settings === 'object') {
    // Save previous settings for comparison
    const previousSettings = { ...inputDataSettings };
    
    // Update settings
    inputDataSettings = {
      ...inputDataSettings,
      ...(settings.audio !== undefined ? { audio: !!settings.audio } : {}),
      ...(settings.windows !== undefined ? { windows: !!settings.windows } : {}),
      ...(settings.systemAudio !== undefined ? { systemAudio: !!settings.systemAudio } : {}),
      ...(settings.screen !== undefined ? { screen: !!settings.screen } : {}),
      ...(settings.location !== undefined ? { location: !!settings.location } : {})
    };

    if (isManagedInputStateForced(managedInputDataSettings.audio)) {
      inputDataSettings.audio = stateToBool(managedInputDataSettings.audio);
    }
    if (isManagedInputStateForced(managedInputDataSettings.windows)) {
      inputDataSettings.windows = stateToBool(managedInputDataSettings.windows);
    }
    if (isManagedInputStateForced(managedInputDataSettings.systemAudio)) {
      inputDataSettings.systemAudio = stateToBool(managedInputDataSettings.systemAudio);
    }
    if (isManagedInputStateForced(managedInputDataSettings.screen)) {
      inputDataSettings.screen = stateToBool(managedInputDataSettings.screen);
    }
    if (isManagedInputStateForced(managedInputDataSettings.location)) {
      inputDataSettings.location = stateToBool(managedInputDataSettings.location);
    }

    // Keep dependency invariant: system audio cannot remain enabled when microphone is off.
    if (!inputDataSettings.audio && inputDataSettings.systemAudio) {
      inputDataSettings.systemAudio = false;
    }
    
    // Stop tracking for disabled options
    if (previousSettings.audio && !inputDataSettings.audio) {
      resetFailureStreak('microphone');
      resetFailureStreak('systemAudio');
      audioCapture.shutdownRecording().catch(error => {
        log.error('Error shutting down audio recording:', error);
      });
    }
    
    if (previousSettings.windows && !inputDataSettings.windows) {
      resetFailureStreak('windows');
      windowsCapture.stopTracking();
    }
    
    // Start tracking for newly enabled options or changed systemAudio preference
    if(isCapturing()) {
      // If audio was already on, but systemAudio changed, we need to restart/update tracking
      if (inputDataSettings.audio && (previousSettings.systemAudio !== inputDataSettings.systemAudio)) {
         // Re-trigger startAudioTracking which updates config and handles restart if internally needed 
         // (though currently startAudioTracking just updates config and checks permission, 
         // doesn't force restart of active recording unless we do it here).
         // The cleaner way is to restart.
         audioCapture.shutdownRecording().then(() => {
             _startAudioTracking();
         }).catch(err => log.error('Error restarting audio for system audio change:', err));
      } else if (!previousSettings.audio && inputDataSettings.audio) {
        _startAudioTracking();
      }
      
      if (!previousSettings.windows && inputDataSettings.windows) {
        // Reset window start retry state on fresh enable
        if (windowStartRetryTimer) {
          clearTimeout(windowStartRetryTimer);
          windowStartRetryTimer = null;
        }
        windowStartRetryCount = 0;
        _startWindowTracking();
      }
    }
  }
  return inputDataSettings;
}





/**
 * Initializes capture functionality and registers all IPC handlers
 * @param {BrowserWindow} mainWindow Reference to the main window for sending IPC messages
 * @param {Function} onAuthError Callback for when authentication errors are detected
 *                               Called with either {authError: true} for general auth failures
 *                               or {tokenExpired: true} for token expiration
 * @param {Function} getIdToken Function to get the current ID token
 * @param {Function} getClientTelemetryEnabled Function to get the current telemetry preference
 * @throws {Error} If mainWindow is not provided or capture interval is not set
 */
function initCapture(mainWindow, onAuthError, getIdToken, getClientTelemetryEnabled = () => true, stateManager = null) {
  if (!mainWindow) {
    throw new Error('Main window must be provided to initialize capture');
  }
  
  if (!captureIntervalMinutes || captureIntervalMinutes <= 0) {
    throw new Error('Capture interval must be set before initializing capture');
  }
  
  // Store the reauthenticate callback
  reauthenticateCallback = onAuthError;
  // Store getIdToken function
  if (typeof getIdToken !== 'function') {
      throw new Error('getIdToken function must be provided to initialize capture');
  }
  getIdTokenFunction = getIdToken;
  if (typeof getClientTelemetryEnabled !== 'function') {
    throw new Error('getClientTelemetryEnabled function must be provided to initialize capture');
  }
  getClientTelemetryEnabledFunction = getClientTelemetryEnabled;

  // Store mainWindow reference
  mainWindowRef = mainWindow;
  stateManagerRef = stateManager;
  
  // Initialize audio capture with main window and buffer duration matching the capture interval
  audioCapture.initialize(mainWindow, {
    bufferDurationMs: captureIntervalMinutes * 60 * 1000
  });
  
  // Handler for updating input data settings
  ipcMain.on('updateInputDataSettings', (event, settings) => {
    updateInputDataSettings(settings);
  });

  ipcMain.on('updateCaptureInterval', (_event, minutes) => {
    if (!ALLOWED_CAPTURE_INTERVAL_MINUTES.has(minutes)) {
      log.warn('Ignoring invalid capture interval:', minutes);
      return;
    }
    setCaptureInterval(minutes);
  });

  ipcMain.on('apply-managed-app-settings', (_event, payload) => {
    applyManagedInputDataOverrides(payload?.capture?.inputData || null);
  });

  // Handler for updating disable screenshots in meetings setting


  // Handler for getting audio capture status
  ipcMain.handle('getAudioCaptureStatus', async (event) => {
    try {
      return audioCapture.getStatus();
    } catch (error) {
      log.error('Error getting audio capture status:', error);
      return { error: error.message };
    }
  });

  // Server-driven rollout for Wi-Fi place fingerprinting. The renderer forwards
  // what `getUserSettings` reported; until it does, collection stays off.
  ipcMain.on('updateLocationFeatureEnabled', (_event, enabled) => {
    locationFeatureEnabled = enabled === true;
  });

  // Passive counterpart to `requestLocationPermission`: reads the current grant
  // without ever raising a prompt, so startup and the recheck button can ask
  // without ambushing someone who has not opted in yet.
  ipcMain.handle('checkLocationPermission', async () => {
    if (!locationFeatureEnabled) {
      return { hasPermission: false, authorization: 'disabled', dataAvailable: false, ssidCount: 0, reason: 'disabled' };
    }

    let result = { hasPermission: false, authorization: 'unavailable', dataAvailable: false, ssidCount: 0, reason: 'unavailable' };
    try {
      result = await probeLocationPermission('passive-check', () => networksCapture.checkLocationPermission());
    } catch (error) {
      log.error('Error checking location permission:', error);
    }

    stateManagerRef?.updateLocationPermission?.(result.hasPermission, result.authorization);
    return result;
  });

  // Location permission has to be its own channel: `updateInputDataSettings` is
  // fire-and-forget, and a denial that never surfaces leaves the toggle reading
  // "on" while nothing is ever recorded.
  let locationPermissionInFlight = false;
  ipcMain.on('requestLocationPermission', async () => {
    if (locationPermissionInFlight) return;
    locationPermissionInFlight = true;

    const { shell } = require('electron');
    const networks = require('./captureNetworks');

    try {
    if (!locationFeatureEnabled) {
      if (mainWindow) {
        applyLocationPermissionResult({
          hasPermission: false,
          authorization: 'disabled',
          dataAvailable: false,
          ssidCount: 0,
          reason: 'disabled'
        }, 'request');
      }
      return;
    }

    let result = { hasPermission: false, authorization: 'unavailable', dataAvailable: false, ssidCount: 0, reason: 'unavailable' };
    try {
      result = await probeLocationPermission('request', () => networks.requestLocationPermission());
    } catch (error) {
      log.error('Error requesting location permission:', error);
    }

    // The payload separates the grant from the data, but the log is still the
    // only place the two are visible together against a timestamp.
    log.info('[networks] location permission result:', JSON.stringify(result));

    applyLocationPermissionResult(result, 'request');

    if (result.hasPermission) return;
    // Match the other permissions: an explicit ask that comes back denied opens
    // Settings immediately. `restricted` is MDM and no pane can undo it.
    if (result.authorization !== 'denied') return;

    if (process.platform === 'darwin') {
      markPermissionFocusOnNextLaunch('location-permission');
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_LocationServices');
      watchForLocationPermissionReturn(mainWindow, networks);
    }
    } finally {
      locationPermissionInFlight = false;
    }
  });

  // Add other capture-related IPC handlers here as needed
  ipcMain.on('requestMicrophonePermission', async (_event, shouldOpenSettings = true) => {
    const { shell } = require('electron');
    const { checkMicrophonePermission } = require('./captureAudio');
    
    const hasPermission = await probePermission('microphone', 'request', () => checkMicrophonePermission(true));
    
    if (hasPermission) {
      if (mainWindow) {
        mainWindow.webContents.send('microphonePermission', { hasPermission: true, source: 'request' });
      }
      return;
    }
    
    if (shouldOpenSettings !== true) {
      if (mainWindow) {
        mainWindow.webContents.send('microphonePermission', { hasPermission: false, source: 'request' });
      }
      return;
    }

    if (mainWindow) {
      mainWindow.webContents.send('microphonePermission', { hasPermission: false, source: 'request' });
    }

    // Open system settings based on platform
    if (process.platform === 'darwin') {
      markPermissionFocusOnNextLaunch('microphone-permission');
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone');
    } else if (process.platform === 'win32') {
      shell.openExternal('ms-settings:privacy-microphone');
    } else if (process.platform === 'linux') {
      if (mainWindow) {
        mainWindow.webContents.send('linux-audio-permission-notice');
      }
      return;
    } else {
      if (mainWindow) {
        mainWindow.webContents.send('microphonePermission', { hasPermission: false, source: 'request' });
      }
      return;
    }
    
    // Check permission on focus
    const app = require('electron').app;
    if (microphonePermissionFocusListener) {
      app.removeListener('browser-window-focus', microphonePermissionFocusListener);
      microphonePermissionFocusListener = null;
    }

    const focusListener = async () => {
      if (microphonePermissionFocusListener === focusListener) {
        microphonePermissionFocusListener = null;
      }
      app.removeListener('browser-window-focus', focusListener);
      
      const newHasPermission = await probePermission('microphone', 'focus-recheck', () => checkMicrophonePermission(true));
      
      if (mainWindow) {
        mainWindow.webContents.send('microphonePermission', { hasPermission: !!newHasPermission, source: 'request' });
      }
    };
    
    microphonePermissionFocusListener = focusListener;
    app.on('browser-window-focus', focusListener);
  });

  // System Audio Permission Request Handler
  ipcMain.on('requestSystemAudioPermission', async (_event, shouldOpenSettings = true) => {
    const { shell } = require('electron');
    const { checkSystemAudioPermission } = require('./captureAudio');
    
    // System audio is part of screen recording permission on macOS
    if (process.platform === 'darwin') {
      const hasSystemAudioPermission = await probePermission(
        'systemAudio',
        'request',
        () =>
          checkSystemAudioPermission({
            activeProbe: shouldOpenSettings === true,
            interactiveScreenProbe: true
          })
      );
      if (hasSystemAudioPermission === null) {
        // Permission check was skipped/in-progress; keep current UI state.
        return;
      }
      if (hasSystemAudioPermission) {
        if (mainWindow) {
          mainWindow.webContents.send('systemAudioPermission', { hasPermission: true, source: 'request' });
        }
        return;
      }
      if (shouldOpenSettings !== true) {
        if (mainWindow) {
          mainWindow.webContents.send('systemAudioPermission', { hasPermission: false, source: 'request' });
        }
        return;
      }
      if (mainWindow) {
        mainWindow.webContents.send('systemAudioPermission', { hasPermission: false, source: 'request' });
      }
      markPermissionFocusOnNextLaunch('system-audio-permission');
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
    } else if (process.platform === 'win32') {
      // Windows system audio capture does not use a dedicated OS permission dialog.
      if (mainWindow) {
        mainWindow.webContents.send('systemAudioPermission', { hasPermission: true, source: 'request' });
      }
      return;
    } else if (process.platform === 'linux') {
      // Linux - no specific permission needed for system audio
      if (mainWindow) {
        mainWindow.webContents.send('systemAudioPermission', { hasPermission: true, source: 'request' });
      }
      return;
    }
    
    // Check permission on focus (for macOS/Windows)
    const app = require('electron').app;
    if (systemAudioPermissionFocusListener) {
      app.removeListener('browser-window-focus', systemAudioPermissionFocusListener);
      systemAudioPermissionFocusListener = null;
    }

    const focusListener = async () => {
      if (systemAudioPermissionFocusListener === focusListener) {
        systemAudioPermissionFocusListener = null;
      }
      app.removeListener('browser-window-focus', focusListener);
      
      if (!mainWindow) return;
      const hasSystemAudioPermission = await probePermission(
        'systemAudio',
        'focus-recheck',
        () =>
          checkSystemAudioPermission({ activeProbe: true, interactiveScreenProbe: false })
      );
      if (hasSystemAudioPermission === null) return;
      mainWindow.webContents.send('systemAudioPermission', { hasPermission: !!hasSystemAudioPermission, source: 'request' });
    };
    
    systemAudioPermissionFocusListener = focusListener;
    app.on('browser-window-focus', focusListener);
  });

  // Windows permission IPC is handled in captureWindows.js to centralize logic
}

/**
 * Collects all input data from the active capture modules without stopping tracking
 * @param {boolean} resetBuffers - Whether to reset data buffers after collection
 * @returns {Promise<Object>} The captured input data
 */
async function collectInputData(resetBuffers = true, options = {}) {
  const includeOpenAIWav = options.includeOpenAIWav === true;
  let inputData = {};
  let captureErrors = {
    screen: false,
    windows: false,
    microphone: false,
    systemAudio: false,
    location: false
  };
  
  // Get system idle time
  try {
    const idleTime = powerMonitor.getSystemIdleTime();
    inputData.idleTime = idleTime;
  } catch (error) {
    log.error('Error getting system idle time:', error);
    // Don't add to captureErrors as this is not a critical failure
  }
  
  // Get the Wi-Fi place fingerprint. Best-effort and never fatal: an unknown
  // place is an honest gap, not a reason to lose a capture.
  logLocationGateChange(!!inputDataSettings.location, locationFeatureEnabled);
  if (inputDataSettings.location && locationFeatureEnabled) {
    try {
      const fingerprint = await networksCapture.collectNetworkFingerprint();
      if (fingerprint) {
        inputData.location = fingerprint;
        resetFailureStreak('location');
      } else if (isLocationPermissionMissing(networksCapture.getLastAuthorization())) {
        // Only a missing grant counts as a failure. An empty room, a
        // switched-off radio, or an Ethernet-only desk also yield no
        // fingerprint, and flagging those would tell the user to fix a
        // permission that is fine.
        captureErrors.location = true;
      } else {
        resetFailureStreak('location');
      }
    } catch (error) {
      log.warn('Error collecting network fingerprint:', error?.message || error);
    }
  }

  // Get audio payload for this capture cycle
  if (inputDataSettings.audio) {
    try {
      const audioInfo = await audioCapture.stopRecording(resetBuffers, { includeOpenAIWav });
      if (audioInfo && audioInfo.error) {
        throw new Error(audioInfo.message || `Audio retrieval failed (${audioInfo.reason || 'unknown'})`);
      }
      if (audioInfo && audioInfo.audioCycle && audioInfo.audioCycle.base64Data) {
        inputData.audioCycle = audioInfo.audioCycle;
      }
      resetFailureStreak('microphone');
      if (inputDataSettings.systemAudio) {
        resetFailureStreak('systemAudio');
      }
    } catch (error) {
      captureErrors.microphone = true;
      if (inputDataSettings.systemAudio) {
        captureErrors.systemAudio = true;
      }
      log.error('Error capturing audio payload:', error);
    }
  }
  
  // Get window data
  let windowData = [];
  let hadWindowDataBeforeFiltering = false;
  if (inputDataSettings.windows) {
    try {
      // Reset timeline after collection
      let windowTimelineBuffer = windowsCapture.getTimelineBuffer(
        captureIntervalMinutes * 60 * 1000, 
        resetBuffers
      );
      
      // Filter out "Unknown Window" entries before checking if we had data
      windowTimelineBuffer = windowTimelineBuffer.filter(entry => {
        const appName = (entry.app || '').trim().toLowerCase();
        const title = (entry.title || '').trim().toLowerCase();
        const isUnknown = appName === 'unknown' && (title === 'unknown window' || title === 'error tracking window');
        return !isUnknown;
      });
      
      // Track if we had real window data before filtering (excluding Unknown entries)
      hadWindowDataBeforeFiltering = windowTimelineBuffer.length > 0;
      
      windowData = await windowsCapture.processTimelineData(windowTimelineBuffer);
      
      if (windowTimelineBuffer.length === 0 && windowsCapture.isTracking()) {
        log.warn('Window tracking is active but no data collected - possible issue with tracking');
        
        // Try to restart window tracking
        try {
          await windowsCapture.stopTracking();
          await windowsCapture.startTracking();
        } catch (restartError) {
          log.error('Failed to restart window tracking:', restartError);
        }
      }
      resetFailureStreak('windows');
    } catch (error) {
      if (isMaskingRulesUnreadable(error)) {
        notifyMaskingRulesUnreadable();
      } else {
        captureErrors.windows = true;
        log.error('Error capturing window data:', error);
      }
    }
  }
  
  // Process activity data
  inputData.activity = [];
  
  try {
    if (inputDataSettings.windows && windowData.length > 0) {
      windowData.forEach(window => {
        inputData.activity.push({
          type: 'window',
          name: window.name,
          title: window.title,
          startTime: window.startTime,
          endTime: window.endTime,
          duration: window.duration
        });
      });
    }
  } catch (error) {
    log.error('Error processing activity data:', error);
    if (inputDataSettings.windows) captureErrors.windows = true;
  }
  
  // Track if activity was filtered out completely (had data before but empty after)
  const noAllowedActivity = hadWindowDataBeforeFiltering && 
                           inputDataSettings.windows && 
                           (!inputData.activity || inputData.activity.length === 0);
  inputData.noAllowedActivity = noAllowedActivity;
  
  inputData.captureErrors = captureErrors;
  return inputData;
}

/**
 * Builds the request body for the captureScreenshot cloud function.
 */
function buildCloudPayload(screenshots, inputData, previousScreenshotData, clientTelemetry) {
  const payload = {
    timestamp: Date.now(),
    screenshots: screenshots,
    previousScreenshotData: previousScreenshotData || null
  };
  if (clientTelemetry) {
    payload.clientTelemetry = clientTelemetry;
  }
  
  if (inputData) {
    if (inputData.audioCycle && inputData.audioCycle.base64Data) {
      const { openai, ...cloudAudioCycle } = inputData.audioCycle;
      payload.audioCycle = cloudAudioCycle;
    }
    if (inputData.idleTime !== undefined) {
      payload.idleTime = inputData.idleTime;
    }
    if (inputData.location) {
      payload.location = inputData.location;
    }
    if (inputData.activity && inputData.activity.length > 0) {
      // Format all timestamps to local time in activity data
      payload.activity = inputData.activity.map(item => {
        // Create a new object without start/end times for the API
        const apiItem = {
          ...item,
          formattedDuration: `${Math.round(item.duration / 1000)}s`  // Duration in seconds
        };
        
        // Remove start/end times from the API payload
        delete apiItem.startTime;
        delete apiItem.endTime;
        delete apiItem.duration;
        
        return apiItem;
      });
    }
  }
  return payload;
}

let fetchForTests = null;

/**
 * POSTs one capture payload to the cloud function. Never throws.
 * @returns {Promise<{sent?: true, tokenExpired?: true, authError?: true, retryable?: boolean}>}
 */
async function postCloudPayload(payload, idToken) {
  const fetch = fetchForTests || await import('node-fetch').then(module => module.default);
  const headers = {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${idToken}`
  };
  const post = () => fetch(FIREBASE_CAPTURE_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120_000)
  });

  let response;
  try {
    try {
      response = await post();
    } catch (fetchError) {
      if (fetchError.name !== 'TimeoutError' || !payload.audioCycle) throw fetchError;
      log.warn('_sendToServer: Request timed out; retrying without audio payload...');
      delete payload.audioCycle;
      response = await post();
    }
  } catch (error) {
    log.error('_sendToServer: Error during data sending:', describeSendError(error));
    return { retryable: true };
  }

  if (response.ok) return { sent: true };

  const errorData = await response.json().catch(() => ({}));
  if (response.status === 401 && errorData.error === 'token_expired') {
    return { tokenExpired: true };
  }
  log.error(`_sendToServer: Data upload failed with status ${response.status}`, errorData);
  if (response.status === 401 || response.status === 403) {
    return { authError: true };
  }
  return { retryable: response.status === 429 || response.status >= 500 };
}

// Uploads that fail on the network or a 5xx/429 in a row. Auth failures have
// their own path (auth-error), so they neither count nor reset the streak.
const UPLOAD_FAILURE_NOTIFY_THRESHOLD = 3;
// The banner also goes out as an OS notification when the window is not
// focused, so a flaky network must not repeat it every few cycles.
const UPLOAD_FAILURE_NOTIFY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
let consecutiveUploadFailures = 0;
let uploadFailureNotifiedAt = null;

/** Notifies once per streak, when it reaches the threshold (about 15 minutes at the default interval), and at most once per cooldown. */
function noteUploadFailure() {
  consecutiveUploadFailures += 1;
  if (consecutiveUploadFailures !== UPLOAD_FAILURE_NOTIFY_THRESHOLD) return;
  log.warn(`[capture] ${consecutiveUploadFailures} capture uploads in a row failed`);
  const now = Date.now();
  if (uploadFailureNotifiedAt !== null && now - uploadFailureNotifiedAt < UPLOAD_FAILURE_NOTIFY_COOLDOWN_MS) return;
  if (!mainWindowRef || mainWindowRef.isDestroyed?.()) return;
  uploadFailureNotifiedAt = now;
  try {
    mainWindowRef.webContents.send('request-notification', {
      id: 'upload-failing',
      title: "Can't reach DoneThat",
      message: "Your activity isn't being saved. Check your VPN, firewall or connection.",
      sticky: false
    });
  } catch (_) {}
}

function resetUploadFailureStreak() {
  consecutiveUploadFailures = 0;
}

const MASKING_RULES_NOTIFY_COOLDOWN_MS = 6 * 60 * 60 * 1000;
let maskingRulesNotifiedAt = null;

/** Says why screenshots and active applications are missing, at most once per cooldown. */
function notifyMaskingRulesUnreadable() {
  log.warn('[capture] Masking rules cannot be read: no screenshots or window data this cycle');
  const now = Date.now();
  if (maskingRulesNotifiedAt !== null && now - maskingRulesNotifiedAt < MASKING_RULES_NOTIFY_COOLDOWN_MS) return;
  if (!mainWindowRef || mainWindowRef.isDestroyed?.()) return;
  maskingRulesNotifiedAt = now;
  try {
    mainWindowRef.webContents.send('request-notification', {
      id: 'masking-rules-unreadable',
      title: "Screenshots aren't being used",
      message: "DoneThat can't read your masking rules. Unlock this computer's keychain, then restart DoneThat.",
      sticky: true
    });
  } catch (_) {}
}

const uploadRetryQueue = createUploadRetryQueue({
  getIdToken: () => (getIdTokenFunction ? getIdTokenFunction() : null),
  send: async (payload, idToken) => {
    const outcome = await postCloudPayload(payload, idToken);
    if (outcome.sent) {
      resetUploadFailureStreak();
      return 'sent';
    }
    if (outcome.retryable || outcome.tokenExpired) return 'retry';
    return 'drop';
  }
});

/**
 * Captures all input data and sends it to Firebase
 * @param {string} idToken The Firebase ID token
 * @param {Object} inputData Additional input data to send (audio, windows)
 * @returns {Promise<Object|boolean>} Response status
 */
async function _sendToServer(idToken, screenshots, inputData = {}, previousScreenshotData = null, clientTelemetry = null) {
  if (!idToken) {
    if (reauthenticateCallback) {
      log.warn('_sendToServer: Calling reauthenticate callback with authError (no token).'); // Keep specific warning
      reauthenticateCallback({ authError: true });
    }
    return { authError: true };
  }

  try {
    // Check if local processing is available
    const localProcessingAvailable = await isLocalProcessingAvailable();
    
    if (localProcessingAvailable) {
      try {
        const result = await processDataLocally(idToken, screenshots, { ...inputData, previousScreenshotData, clientTelemetry, captureIntervalMinutes });
        return result;
      } catch (error) {
        // Handle local processing auth errors consistently with cloud path
        const isFirebaseAuthError = error && error.source === 'FIREBASE';
        const isTokenExpired = isFirebaseAuthError && error.code === 'TOKEN_EXPIRED';
        const isAuthError = isFirebaseAuthError && (error.code === 'AUTH_ERROR' || error.status === 401 || error.status === 403);
        
        if (isTokenExpired) {
          if (reauthenticateCallback) {
            log.warn('_sendToServer(local): Calling reauthenticate callback with tokenExpired.');
            reauthenticateCallback({ tokenExpired: true });
          }
          return { tokenExpired: true };
        }
        
        if (isAuthError) {
          if (reauthenticateCallback) {
            log.warn('_sendToServer(local): Calling reauthenticate callback with authError.');
            reauthenticateCallback({ authError: true });
          }
          return { authError: true };
        }
        
        // Non-auth errors in local path: already notified inside processLocal
        // Just propagate
        throw error;
      }
    } else {
      const payload = buildCloudPayload(screenshots, inputData, previousScreenshotData, clientTelemetry);
      const outcome = await postCloudPayload(payload, idToken);

      if (outcome.sent) {
        resetUploadFailureStreak();
        uploadRetryQueue.flush().catch(() => {});
        return true;
      }
      if (outcome.tokenExpired) {
        if (reauthenticateCallback) {
          log.warn('_sendToServer: Calling reauthenticate callback with tokenExpired.');
          reauthenticateCallback({ tokenExpired: true });
        }
        uploadRetryQueue.enqueue(payload, idToken);
        return { tokenExpired: true };
      }
      if (outcome.authError) {
        if (reauthenticateCallback) {
          log.warn('_sendToServer: Calling reauthenticate callback with authError.');
          reauthenticateCallback({ authError: true });
        }
        return { authError: true };
      }
      if (outcome.retryable) {
        noteUploadFailure();
        uploadRetryQueue.enqueue(payload, idToken);
      } else {
        // Any other 4xx: the server was reached, so this is not a connection problem.
        resetUploadFailureStreak();
      }
      return false;
    }
  } catch (error) {
    log.error('_sendToServer: Error during data sending:', describeSendError(error));
    return false;
  }
}

/**
 * Captures screenshots and sends them for processing
 * @param {string} idToken The Firebase ID token
 * @returns {Promise<Object|boolean>} Response status
 */
async function captureAndSend(idToken) {
  try {
    let screenshotDurationMs = 0;
    let inputCollectionDurationMs = 0;
    let sendDurationMs = 0;

    // Get previous screenshots BEFORE capturing new ones (they represent the ~5min-ago snapshot).
    // Only this account's: the cache is keyed by the uid in the cycle's token.
    const accountUid = uidFromIdToken(idToken);
    const previousScreenshotData = getPreviousScreenshots(captureIntervalMinutes, accountUid);

    const captureErrors = {
      screen: false,
      windows: false,
      microphone: false,
      systemAudio: false,
      location: false
    };

    // Capture screenshots only if enabled
    let screenshots = [];
    let detailedScreenshots = []
    const screenshotPhaseStartedAt = Date.now();
    if (inputDataSettings.screen !== false) {
      try {
        detailedScreenshots = await captureScreenshotDetailed({ caller: 'periodic' });
        screenshots = detailedScreenshots.map((entry) => entry.imageDataUrl)
        resetFailureStreak('screen');
      } catch (error) {
        captureErrors.screen = true;
        log.error('Error capturing screenshots:', error);
        screenshots = [];
        detailedScreenshots = []
      }
    }
    
    const localProvider = await getLocalProvider();

    detailedScreenshots = await maskScreenshotsForCycle(detailedScreenshots, localProvider)
    screenshots = detailedScreenshots.map((entry) => entry.imageDataUrl)

    const validScreenshots = screenshots.filter((shot) => isValidImageDataUrl(shot));
    if (validScreenshots.length !== screenshots.length) {
      log.warn(`[capture] Dropped ${screenshots.length - validScreenshots.length} invalid screenshot(s) before diff`);
    }
    screenshots = validScreenshots;

    // Save for next cycle's diff comparison (must be after exclusions, before bounding boxes)
    saveCurrentScreenshot(screenshots, accountUid);

    // Apply image diff bounding boxes (compare with previous, draw red boxes on changes)
    try {
      screenshots = await applyImageDiffBoundingBoxes(screenshots, previousScreenshotData);
    } catch (error) {
      log.warn('Error applying image diff bounding boxes:', error);
    }
    screenshotDurationMs = Date.now() - screenshotPhaseStartedAt;
    recordCyclePhaseDuration('screenshot', screenshotDurationMs);

    if (!screenshots || screenshots.length === 0) {
        // No screenshots captured, continuing with other data
    }

    if (inputDataSettings.screen !== false && (!screenshots || screenshots.length === 0)) {
      try {
        const hasScreenPermission = await checkScreenCapturePermission('capture-cycle');
        if (hasScreenPermission === false) {
          captureErrors.screen = true;
        }
      } catch (_) {}
    }

    const includeOpenAIWav = localProvider === 'openai';

    // Get input data while resetting buffers
    const inputCollectionStartedAt = Date.now();
    const inputData = await collectInputData(true, { includeOpenAIWav });
    inputCollectionDurationMs = Date.now() - inputCollectionStartedAt;
    recordCyclePhaseDuration('input_collection', inputCollectionDurationMs);
    const moduleErrors = inputData.captureErrors || {};
    captureErrors.windows = !!moduleErrors.windows;
    captureErrors.microphone = !!moduleErrors.microphone;
    captureErrors.systemAudio = !!moduleErrors.systemAudio;
    captureErrors.location = !!moduleErrors.location;


    // Check if any capture errors occurred
    if (captureErrors.screen || captureErrors.windows || captureErrors.microphone || captureErrors.systemAudio || captureErrors.location) {
      // Pass the specific errors to the handler
      handleCaptureError(new Error('Capture module error detected'), 'module-specific', captureErrors, false);
    }
    delete inputData.captureErrors; // Remove this property before sending
    
    // Remove internal-only flag before sending.
    // We still upload each cycle even when no activity is allowed.
    delete inputData.noAllowedActivity;

    // Check if we have any data to upload
    const hasScreenshots = screenshots && screenshots.length > 0;
    const hasAudioCycle = !!(inputData && inputData.audioCycle && inputData.audioCycle.base64Data);
    const hasActivity = inputData && inputData.activity && inputData.activity.length > 0;
    const hasAnyPayloadData = !!(hasScreenshots || hasAudioCycle || hasActivity);
    if (!hasAnyPayloadData) {
      log.debug('[capture] Uploading empty capture payload (no screenshots/audio/activity this cycle)');
    }
    
    const timestamp = Date.now()
    let dumpDir = null
    const localProcessingAvailable = await isLocalProcessingAvailable()
    const pathType = localProcessingAvailable ? 'local' : 'cloud'
    const scaledPreviousScreenshotData = previousScreenshotData?.images?.length
      ? {
          timestamp: previousScreenshotData.timestamp,
          scale: PREVIOUS_SCREENSHOT_SCALE_FACTOR,
          images: previousScreenshotData.images.map((img) => {
            const dataUrl = img?.base64Data ?? img
            if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return { ...img }
            try {
              return { ...img, base64Data: scaleScreenshotToPreviousSize(dataUrl) }
            } catch {
              return { ...img }
            }
          })
        }
      : previousScreenshotData
    const previousForUpload = hasScreenshots ? scaledPreviousScreenshotData : null
    try {
      dumpDir = await saveCaptureDump(
        screenshots,
        inputData,
        timestamp,
        pathType,
        previousForUpload,
        !hasAnyPayloadData
      )
    } catch (e) {
      log.warn('[capture] Capture dump save failed:', e?.message)
    }

    const completedTelemetry = consumeCompletedCycleTelemetry();
    const clientTelemetry = isClientTelemetryEnabled() ? completedTelemetry : null;
    const sendStartedAt = Date.now();
    const sendResult = await _sendToServer(idToken, screenshots, inputData, previousForUpload, clientTelemetry)
    sendDurationMs = Date.now() - sendStartedAt;
    recordCyclePhaseDuration('send', sendDurationMs);

    recordSignal('capture_cycle_phases_end', {
      screenshotMs: Math.round(screenshotDurationMs),
      collectMs: Math.round(inputCollectionDurationMs),
      sendMs: Math.round(sendDurationMs),
      localPath: localProcessingAvailable ? '1' : '0'
    })

    const sendFailed = sendResult === false
      || !!(sendResult && typeof sendResult === 'object' && (sendResult.authError || sendResult.tokenExpired || sendResult.success === false));
    if (sendFailed && clientTelemetry) {
      requeueCompletedCycleTelemetry(clientTelemetry);
    }

    return {
      sendResult,
      dumpDir,
      hadAudio: hasAudioCycle
    }
  } catch (error) {
    // Handle errors specifically from captureScreenshot or collectInputData
    handleCaptureError(error, 'unknown', null, false);
    return false;
  }
}

/**
 * Masks excluded apps out of this cycle's screenshots. When masking fails, the cycle
 * goes without screenshots. The on-device path OCRs them into text, so there masking
 * that could not be applied (no window or display data) counts as a failure too.
 * @returns {Promise<Array>} Masked screenshot entries, or [] when masking failed
 */
async function maskScreenshotsForCycle(detailedScreenshots, localProvider) {
  const isBundled = localProvider === 'bundled';
  try {
    const masked = await applyAppExclusionsToDetailedScreenshots(detailedScreenshots, { throwOnError: isBundled });
    if (Array.isArray(masked)) return masked;
    log.warn('[capture] App exclusion masking returned no screenshot list');
  } catch (error) {
    log.warn('Error applying app exclusions to screenshots:', error?.name || 'Error');
    if (isMaskingRulesUnreadable(error)) notifyMaskingRulesUnreadable();
  }
  if (detailedScreenshots.length > 0) {
    log.warn(`[capture] Dropping ${detailedScreenshots.length} screenshot(s) this cycle: app exclusion masking failed`);
  }
  return [];
}

// Helper function to handle errors during capture interval
function handleCaptureError(error, context, captureErrors = null, stopCapture = true) {
  log.error(`handleCaptureError: Error details (Context: ${context}):`, error); // Keep error log
  
  // Only stop the capture interval if requested
  if (stopCapture) {
    stopCaptureInterval();
  }

  const runtimeIssues = {};
  let dialogOptions = null;
  
  // Map of feature types to their friendly names
  const featureNames = {
    screen: 'Screenshare capture',
    windows: 'Window tracking',
    microphone: 'Microphone capture',
    systemAudio: 'System audio capture',
    location: 'Nearby network detection'
  };
  
  if (captureErrors) {
    let shouldNotifyRenderer = false;
    // Track persistent runtime issues without mutating user settings
    Object.keys(captureErrors).forEach(feature => {
      if (captureErrors[feature] && featureNames[feature]) {
        const streak = incrementFailureStreak(feature);
        const threshold = RUNTIME_ISSUE_THRESHOLDS[feature] || 4;

        if (streak >= threshold) {
          // On macOS, suppress the screen runtime-issue flag when TCC reports
          // access is granted. The streak is then almost certainly a transient
          // ScreenCaptureKit hiccup, not a permission loss, and flagging it
          // would incorrectly trip the renderer into showing a "permission
          // denied" UI.
          if (feature === 'screen' && getMacScreenAccessStatus && getMacScreenAccessStatus() === 'granted') {
            log.warn(`[capture] Screen capture failures reached threshold (${streak}/${threshold}) but macOS TCC reports granted; suppressing runtime-issue flag`);
            resetFailureStreak(feature);
            return;
          }

          runtimeIssues[feature] = {
            status: 'degraded',
            threshold,
            streak
          };

          // The renderer cannot re-derive this, and denied vs restricted decide
          // both the wording and whether a Settings button would do anything.
          if (feature === 'location') {
            runtimeIssues[feature].authorization = networksCapture.getLastAuthorization();
          }
          resetFailureStreak(feature);
          shouldNotifyRenderer = true;

          // If context matches this feature, set dialog options
          if (context.includes(feature)) {
            const isPermissionError = context.includes('permission');

            dialogOptions = {
              type: 'warning',
              title: isPermissionError ? 'Permission Denied' : 'Capture Error',
              message: `${featureNames[feature]} ${isPermissionError ? 'permission denied' : 'failed'}`,
              detail: `${featureNames[feature]} is currently unavailable after repeated failures. ${
                isPermissionError
                  ? `Check ${
                    feature === 'screen'
                      ? 'screen recording'
                      : (feature === 'windows'
                        ? (process.platform === 'darwin' ? 'screen recording' : 'window access')
                        : (feature === 'microphone'
                          ? 'microphone'
                          : 'system audio'))
                  } permissions in system settings.`
                  : `Error: ${error.message}`
              }`
            };
          }
        } else {
          log.warn(`[capture] ${feature} failure ${streak}/${threshold}; keeping toggle enabled`);
        }
      }
    });

    if (!shouldNotifyRenderer) {
      return;
    }
  } else {
    // Unknown source: keep user toggles unchanged and retry next cycle.
    log.warn('Unknown capture error source - preserving capture settings');
    dialogOptions = {
      type: 'warning',
      title: 'Capture Error',
      message: 'Capture issue detected',
      detail: 'Capture will retry automatically. Error: ' + error.message
    };
  }
  
  // Notify renderer to flag potential permission issues inferred from repeated failures.
  if (mainWindowRef) {
    try { mainWindowRef.webContents.send('flag-permission-issues', { runtimeIssues }); } catch (e) {}
  } else {
    log.warn('mainWindowRef is not available, cannot send flag-permission-issues event.');
  }
  
  // Suppress system dialogs for permission-denied cases to avoid alert noise during revocation
  if (dialogOptions && mainWindowRef) {
    const isPermissionCase = /permission denied/i.test(dialogOptions.message || '')
    if (!isPermissionCase) {
      const { dialog } = require('electron');
      dialog.showMessageBox(mainWindowRef, dialogOptions);
    }
  }
}

async function maybeCleanupWindowCache() {
  if (!inputDataSettings.windows) {
    return;
  }

  const now = Date.now();
  if ((now - lastWindowCacheCleanupAt) < WINDOW_CACHE_CLEANUP_INTERVAL_MS) {
    return;
  }

  lastWindowCacheCleanupAt = now;
  try {
    await windowsCapture.getAllVisibleWindows();
  } catch (error) {
    log.warn('[windows] Periodic cache cleanup failed:', error?.message || error);
  }
}

// Internal function to run a single capture cycle
async function _runCaptureCycle() {
  if (captureCycleInFlight) {
    const stalledMs = Date.now() - captureCycleStartedAt;
    const deadlineMs = Math.max(
      CYCLE_STALL_DEADLINE_INTERVALS * (captureIntervalMinutes || 5) * 60 * 1000,
      MIN_CYCLE_STALL_DEADLINE_MS
    );
    if (stalledMs < deadlineMs) {
      log.warn('_runCaptureCycle: Previous cycle still running; skipping overlap.');
      recordCaptureCycleSkippedOverlap();
      return;
    }
    // Past the deadline. Abandon the cycle rather than cancel it: whatever it is
    // waiting on keeps running, and a send that lands late still stores its
    // capture (writes are keyed by the capture timestamp). What stops is this
    // cycle's claim on the guard, so tracking resumes instead of staying dead
    // until the app restarts.
    log.error(`_runCaptureCycle: Abandoning cycle stalled for ${Math.round(stalledMs / 1000)}s; starting a fresh cycle.`);
    recordSignal('capture_cycle_abandoned', {
      stalledSeconds: Math.round(stalledMs / 1000),
      deadlineSeconds: Math.round(deadlineMs / 1000)
    });
    endCycle({ status: 'abandoned' });
    captureCycleInFlight = false;
  }

  const cycleGeneration = ++captureCycleGeneration;
  captureCycleInFlight = true;
  captureCycleStartedAt = Date.now();
  beginCycle({ captureIntervalMin: captureIntervalMinutes });
  let cycleStatus = 'success';
  let cycleAuthError = false;
  let cycleTokenExpired = false;
  let cycleCaptureResult = null;
  try {
    // Fetch the current token *inside* the cycle
    const currentIdToken = getIdTokenFunction ? getIdTokenFunction() : null;

    // Check if token exists before proceeding
    if (!currentIdToken) {
      log.warn('_runCaptureCycle: No ID token available. Skipping capture cycle.');
      // Optionally, trigger re-authentication or stop interval if needed
      // For now, just skip this cycle
      // Re-evaluate if stopping is better - currently relies on _sendToServer detecting lack of token
      if (reauthenticateCallback) {
        reauthenticateCallback({ authError: true }); // Signal general auth error if no token
      }
      cycleStatus = 'auth_error';
      cycleAuthError = true;
      return; // Exit the cycle
    }

    // Start audio capture if needed
    if (inputDataSettings.audio && !audioCapture.getStatus().tracking) {
      // Refresh cached permission state without prompting so each cycle can recover
      // after permissions are granted again.
      try {
        await audioCapture.checkMicrophonePermissionPassive(true);
      } catch (error) {
        log.warn('Passive microphone permission refresh failed:', error?.message || error);
      }

      if (inputDataSettings.systemAudio) {
        try {
          const hasSystemAudioPermission = await audioCapture.checkSystemAudioPermission({
            activeProbe: false,
            interactiveScreenProbe: false
          });
          if (hasSystemAudioPermission === false && mainWindowRef) {
            mainWindowRef.webContents.send('systemAudioPermission', {
              hasPermission: false,
              source: 'runtime-check'
            });
          }
        } catch (error) {
          log.warn('Passive system audio permission refresh failed:', error?.message || error);
        }
      }

      await _startAudioTracking();
    }
    
    // Start window tracking if needed
    if (inputDataSettings.windows && !windowsCapture.isTracking()) {
      await _startWindowTracking();
    }

    // Capture and send data, passing the fetched token
    cycleCaptureResult = await captureAndSend(currentIdToken); // Pass currentIdToken
    const sendResult = cycleCaptureResult && Object.prototype.hasOwnProperty.call(cycleCaptureResult, 'sendResult')
      ? cycleCaptureResult.sendResult
      : cycleCaptureResult
    if (sendResult && typeof sendResult === 'object') {
      if (sendResult.authError) {
        cycleStatus = 'auth_error';
        cycleAuthError = true;
      } else if (sendResult.tokenExpired) {
        cycleStatus = 'token_expired';
        cycleTokenExpired = true;
      } else if (sendResult.success === false) {
        cycleStatus = 'send_failed';
      }
    } else if (sendResult === false) {
      cycleStatus = 'send_failed';
    }
    await maybeCleanupWindowCache();
  } catch (error) {
    // Handle errors from captureAndSend or other cycle errors
    log.error('Error during capture cycle:', error);
    handleCaptureError(error, 'capture-cycle', null, false); 
    cycleStatus = 'error';
  } finally {
    if (cycleGeneration !== captureCycleGeneration) {
      // Abandoned earlier; a later cycle owns the guard and the telemetry now.
      log.warn('_runCaptureCycle: Abandoned cycle finished late; discarding its result.');
      return;
    }
    const cycleTelemetry = endCycle({
      status: cycleStatus,
      authError: cycleAuthError,
      tokenExpired: cycleTokenExpired
    });
    if (cycleCaptureResult?.dumpDir && (cycleCaptureResult?.sendResult?.structured || cycleCaptureResult?.sendResult?.parameters || cycleTelemetry)) {
      try {
        appendCaptureDump(cycleCaptureResult.dumpDir, cycleCaptureResult?.sendResult?.structured, cycleCaptureResult?.sendResult?.parameters, cycleTelemetry)
      } catch (e) {
        log.warn('Capture dump append failed:', e?.message)
      }
    }
    recordSignal('capture_cycle_end', {
      sinceLaunchMs: Math.max(0, Date.now() - captureModuleStartedAt),
      isFirstCycle: cycleTelemetry?.cycleId === 1 ? '1' : '0',
      totalMs: Math.round(cycleTelemetry?.captureCycleDurationMs || 0),
      hadAudio: cycleCaptureResult?.hadAudio ? '1' : '0',
      success: cycleStatus === 'success' ? '1' : '0'
    })
    captureCycleInFlight = false;
  }
}

/**
 * Starts the capture interval
 * @returns {number} The interval ID
 */
function startCaptureInterval() {
  // Token is now fetched inside _runCaptureCycle
  // Clear existing interval and stop tracking
  stopCaptureInterval(); // Ensure clean state
  captureCycleInFlight = false;
  lastWindowCacheCleanupAt = 0;
  
  // Reset window start retry state on fresh interval start
  if (windowStartRetryTimer) {
    clearTimeout(windowStartRetryTimer);
    windowStartRetryTimer = null;
  }
  windowStartRetryCount = 0;

  // Start window tracking immediately if enabled (don't wait for first capture cycle)
  // This is needed for app exclusions to work immediately
  if (inputDataSettings.windows && !windowsCapture.isTracking()) {
    _startWindowTracking();
  }

  // Wait 1 minute before first capture
  initialCaptureDelayTimer = setTimeout(() => {
    initialCaptureDelayTimer = null;
    _runCaptureCycle().catch(error => {
      log.error('Error during initial capture cycle run:', error);
      // handleCaptureError is called within _runCaptureCycle
    });
  }, 60000);

  return scheduleRepeatingCaptureInterval();
}

/**
 * Stops the capture interval and all tracking completely.
 * This is the MAIN function to call when you want to fully stop all capturing activities.
 */
function stopCaptureInterval() {  
  if (screenshotInterval) {
    clearInterval(screenshotInterval);
    screenshotInterval = null;
  }
  // Cancel initial capture delay
  if (initialCaptureDelayTimer) {
    clearTimeout(initialCaptureDelayTimer);
    initialCaptureDelayTimer = null;
  }
  // Cancel any pending window-tracking start retries
  if (windowStartRetryTimer) {
    clearTimeout(windowStartRetryTimer);
    windowStartRetryTimer = null;
  }
  windowStartRetryCount = 0;
  // Bumping the generation disowns any cycle still in flight, so its late
  // `finally` cannot resurrect the guard after capturing has been stopped.
  captureCycleGeneration += 1;
  captureCycleInFlight = false;
  
  // Stop ongoing captures
  if (inputDataSettings.audio) {
    audioCapture.shutdownRecording().catch(error => {
      log.error('Error shutting down audio recording:', error);
    });
  }
  
  if (inputDataSettings.windows) {
    windowsCapture.stopTracking();
  }
}

/**
 * Checks if capture interval is currently active
 * @returns {boolean} True if capturing is active
 */
function isCapturing() {
  const isActive = screenshotInterval !== null;
  return isActive;
}

function getInputDataSettings() {
  return { ...inputDataSettings };
}

/**
 * Runs one capture cycle now when recording is on, instead of waiting for the
 * first-cycle delay (finishing setup in the web app shows a capture straight
 * away). The regular interval then continues from now. A cycle still running is
 * not doubled: _runCaptureCycle skips an overlap itself.
 * @returns {{started: boolean, reason?: string}}
 */
function captureNow() {
  if (!isCapturing()) return { started: false, reason: 'not-recording' };
  if (initialCaptureDelayTimer) {
    clearTimeout(initialCaptureDelayTimer);
    initialCaptureDelayTimer = null;
  }
  scheduleRepeatingCaptureInterval();
  _runCaptureCycle().catch((error) => {
    log.error('captureNow: Error during capture cycle:', error);
  });
  return { started: true };
}

/**
 * Sign-out: drops what was kept for the signed-out account, so the next one's
 * uploads never carry it: queued retries, the previous screenshots and the
 * completed cycle telemetry waiting for the next upload.
 */
function clearAccountCaptureState() {
  uploadRetryQueue.clear();
  resetUploadFailureStreak();
  clearPreviousScreenshots();
  clearCompletedCycleTelemetry();
}

module.exports = {
  captureAndSend,
  startCaptureInterval,
  stopCaptureInterval,
  isCapturing,
  captureNow,
  clearAccountCaptureState,
  getInputDataSettings,
  setCaptureInterval,
  initCapture,

  collectInputData,
  __test__: {
    updateInputDataSettings,
    handleCaptureError,
    isLocationPermissionMissing,
    applyManagedInputDataOverrides,
    buildCloudPayload,
    maskScreenshotsForCycle,
    postCloudPayload,
    sendToServer: _sendToServer,
    uploadRetryQueue,
    setFetchForTests: (fn) => { fetchForTests = fn; }
  }
}; 
