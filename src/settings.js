const { getFirestore, doc, onSnapshot } = require("@firebase/firestore");
const { getAuth } = require("firebase/auth");
const { httpsCallable } = require("firebase/functions");
const { firebaseApp, functions } = require("./firebase.js");
const { logAnalyticsEvent } = require('./analytics.js');
const {
  hasWindowsPermission,
  hasScreenCapturePermission,
  isCaptureReadinessReady,
  updateSettingsReady
} = require('./app-state.js');
const ipcRenderer = window.electronAPI;

const { refreshAuthToken } = require('./auth.js');
const packageInfo = require('../package.json');
const { showBanner } = require('./notify.js');

// Use shared Firebase app (with App Check) and regioned services
const db = getFirestore(firebaseApp, "europe-west1");

// Create callable function references
const getUserSettingsFunction = httpsCallable(functions, "getUserSettings");
const updateUserSettingsFunction = httpsCallable(functions, "updateUserSettings");

// Module variables to store callbacks
let loadUserSettingsCallback = null;
let showSpinner = null;
let hideSpinner = null;
let navigateToView = null;
let settingsUnsubscribe = null;

// Settings state
let userTimezone = "UTC"; // Default timezone
// Defaults match the backend's: every day, all day.
let workdays = [0, 1, 2, 3, 4, 5, 6]; // 0=Sun, 6=Sat
let workhours = { start: "00:00", end: "23:59" };
let inputData = {
  windows: true,
  audio: false,
  systemAudio: false,
  screen: true,
  location: false
};
let inputDataManagedLocks = {
  windows: false,
  audio: false,
  systemAudio: false,
  screen: false,
  location: false
};
// Server-driven rollout, reported by getUserSettings. Until it says otherwise
// the card stays hidden and main never scans.
let locationFeatureEnabled = false;
let managedAppSettings = null;
let lastManagedSettingsSignature = null;
let lastManualPauseAllowed = true;
const LOCKED_TOOLTIP = 'Managed by your organization';
const MASKED_SECRET = '************************';
const MANAGED_LIST_MODE_FIXED = 'fixed';
const MANAGED_LIST_MODE_MINIMUM = 'minimum';
const MANAGED_INPUT_ENABLED = 'enabled';
const MANAGED_INPUT_OPTIONAL = 'optional';
const MANAGED_INPUT_DISABLED = 'disabled';
const DEFAULT_CAPTURE_INTERVAL_MINUTES = 5;
const ALLOWED_CAPTURE_INTERVAL_MINUTES = [1, 2, 3, 5, 6];
const llmManagedLocks = {
  gemini: false,
  openAICompatible: false,
  bundled: false
};
let bundledModelSummary = null;
let bundledModelBusy = false;
let bundledModelDeleteArmed = false;
let bundledModelDeleteArmTimer = null;
const BUNDLED_DELETE_CONFIRM_MS = 6000;
const BUNDLED_NOT_PROCESSED_NOTICE = "Captures won't be processed. Turn the on-device model off, or off and on again to download it.";
let applySaveCaptureManagedConfig = null;
let waylandWindowsPersistInFlight = false;

function isWaylandLinuxSession() {
  return window.electronAPI.platform === 'linux' && !!window.electronAPI.isWayland;
}

function isWaylandWindowsForcedOff() {
  return isWaylandLinuxSession();
}

function isManagedValue(value) {
  return value !== null && value !== undefined;
}

function normalizeBoolOrNull(value) {
  if (!isManagedValue(value)) return null;
  return !!value;
}

function normalizeManagedInputState(value) {
  if (!isManagedValue(value)) return null;
  if (value === MANAGED_INPUT_ENABLED || value === MANAGED_INPUT_OPTIONAL || value === MANAGED_INPUT_DISABLED) {
    return value;
  }
  if (value === true) return MANAGED_INPUT_ENABLED;
  if (value === false) return MANAGED_INPUT_DISABLED;
  return null;
}

function isManagedInputStateForced(value) {
  return value === MANAGED_INPUT_ENABLED || value === MANAGED_INPUT_DISABLED;
}

function resolveInputDataValue(managedState, storedValue, fallbackValue) {
  if (managedState === MANAGED_INPUT_ENABLED) return true;
  if (managedState === MANAGED_INPUT_DISABLED) return false;
  return storedValue != null ? !!storedValue : fallbackValue;
}

function normalizeCaptureIntervalMinutes(value) {
  return ALLOWED_CAPTURE_INTERVAL_MINUTES.includes(value)
    ? value
    : DEFAULT_CAPTURE_INTERVAL_MINUTES;
}

function normalizeManagedListMode(value, fallback = MANAGED_LIST_MODE_FIXED) {
  if (value === MANAGED_LIST_MODE_MINIMUM) return MANAGED_LIST_MODE_MINIMUM;
  if (value === MANAGED_LIST_MODE_FIXED) return MANAGED_LIST_MODE_FIXED;
  return fallback;
}

function normalizeTitlePatterns(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((pattern) => typeof pattern === 'string')
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0);
}

function normalizeAppExclusions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const appName = typeof item.appName === 'string' ? item.appName.trim() : '';
      if (!appName) return null;
      return {
        appName,
        titlePatterns: normalizeTitlePatterns(item.titlePatterns),
        ignoreActivity: !!item.ignoreActivity
      };
    })
    .filter(Boolean);
}

function normalizeManagedAppExclusionsConfig(value) {
  if (!isManagedValue(value)) return null;
  if (Array.isArray(value)) {
    return {
      mode: MANAGED_LIST_MODE_FIXED,
      entries: normalizeAppExclusions(value)
    };
  }
  if (!value || typeof value !== 'object') return null;
  const hasExplicitConfig =
    isManagedValue(value.mode) ||
    isManagedValue(value.entries) ||
    isManagedValue(value.list) ||
    isManagedValue(value.apps);
  if (!hasExplicitConfig) return null;

  const entries = normalizeAppExclusions(
    value.entries ?? value.list ?? value.apps ?? []
  );
  return {
    mode: normalizeManagedListMode(value.mode, MANAGED_LIST_MODE_FIXED),
    entries
  };
}

function normalizeManagedSaveCaptureDataConfig(value) {
  if (!isManagedValue(value) || !value || typeof value !== 'object') return null;
  const hasExplicitConfig = isManagedValue(value.enabled) || isManagedValue(value.path);
  if (!hasExplicitConfig) return null;

  return {
    enabled: normalizeBoolOrNull(value.enabled),
    path: typeof value.path === 'string' ? value.path.trim() : null
  };
}

function normalizeManagedGeminiConfig(value) {
  if (!isManagedValue(value) || !value || typeof value !== 'object') return null;
  const hasExplicitConfig = isManagedValue(value.enabled) || isManagedValue(value.apiKey);
  if (!hasExplicitConfig) return null;

  return {
    enabled: normalizeBoolOrNull(value.enabled),
    apiKey: typeof value.apiKey === 'string' ? value.apiKey.trim() : null
  };
}

function normalizeManagedOpenAICompatibleConfig(value) {
  if (!isManagedValue(value) || !value || typeof value !== 'object') return null;
  const hasExplicitConfig =
    isManagedValue(value.enabled) || isManagedValue(value.endpoint) || isManagedValue(value.model) || isManagedValue(value.apiKey);
  if (!hasExplicitConfig) return null;

  return {
    enabled: normalizeBoolOrNull(value.enabled),
    endpoint: typeof value.endpoint === 'string' ? value.endpoint.trim() : null,
    model: typeof value.model === 'string' ? value.model.trim() : null,
    apiKey: typeof value.apiKey === 'string' ? value.apiKey.trim() : null
  };
}

function normalizeAppSettings(raw) {
  const recordingRaw = raw?.recording;
  const captureRaw = raw?.capture;
  const localRaw = raw?.localProcessing;

  const appExclusions = normalizeManagedAppExclusionsConfig(captureRaw?.appExclusions);
  const saveCaptureData = normalizeManagedSaveCaptureDataConfig(captureRaw?.saveCaptureData);
  const gemini = normalizeManagedGeminiConfig(localRaw?.gemini);
  const openAICompatible = normalizeManagedOpenAICompatibleConfig(localRaw?.openAICompatible);

  return {
    recording: {
      manualPauseEnabled: normalizeBoolOrNull(recordingRaw?.manualPauseEnabled)
    },
    capture: {
      inputData: {
        windows: normalizeManagedInputState(captureRaw?.inputData?.windows),
        audio: normalizeManagedInputState(captureRaw?.inputData?.audio),
        systemAudio: normalizeManagedInputState(captureRaw?.inputData?.systemAudio),
        screen: normalizeManagedInputState(captureRaw?.inputData?.screen),
        location: normalizeManagedInputState(captureRaw?.inputData?.location)
      },
      appExclusions,
      saveCaptureData
    },
    localProcessing: {
      gemini,
      openAICompatible
    }
  };
}

function setManagedCardLock(elementOrId, locked, tooltip = LOCKED_TOOLTIP) {
  const element = typeof elementOrId === 'string'
    ? document.getElementById(elementOrId)
    : elementOrId;
  if (!element) return;
  element.classList.toggle('managed-locked-card', !!locked);
  if (locked) {
    element.title = tooltip;
  } else {
    element.removeAttribute('title');
  }
}

function setManagedRowLock(checkbox, locked, tooltip = LOCKED_TOOLTIP) {
  if (!checkbox) return;
  const row = checkbox.closest('.flex.items-center.justify-between');
  if (row) {
    row.classList.toggle('managed-locked-row', !!locked);
    if (locked) {
      row.title = tooltip;
    } else {
      row.removeAttribute('title');
    }
  }
}

function applyManualPausePolicy(manualPauseEnabled) {
  const isAllowed = manualPauseEnabled !== false;
  try {
    document.body.dataset.manualPauseAllowed = isAllowed ? 'true' : 'false';
  } catch (_) {}
  if (lastManualPauseAllowed !== isAllowed) {
    lastManualPauseAllowed = isAllowed;
    document.dispatchEvent(new CustomEvent('manual-pause-policy-updated', {
      detail: { isAllowed }
    }));
  }
}

function pushManagedSettingsToMain() {
  if (!managedAppSettings) return;
  let signature = '';
  try {
    signature = JSON.stringify(managedAppSettings);
  } catch (_) {
    return;
  }
  if (signature === lastManagedSettingsSignature) return;
  lastManagedSettingsSignature = signature;
  ipcRenderer.send('apply-managed-app-settings', managedAppSettings);
}

function applyInputDataManagedLockUI() {
  const audioCheckbox = document.getElementById('audioCheckbox');
  const systemAudioCheckbox = document.getElementById('systemAudioCheckbox');
  const screenCheckbox = document.getElementById('screenCheckbox');
  const windowsCheckbox = document.getElementById('windowsCheckbox');

  if (screenCheckbox) {
    screenCheckbox.disabled = !!inputDataManagedLocks.screen;
    setManagedRowLock(screenCheckbox, !!inputDataManagedLocks.screen);
  }
  if (windowsCheckbox) {
    windowsCheckbox.disabled = !!inputDataManagedLocks.windows || isWaylandWindowsForcedOff();
    setManagedRowLock(windowsCheckbox, !!inputDataManagedLocks.windows);
  }
  if (audioCheckbox) {
    audioCheckbox.disabled = !!inputDataManagedLocks.audio;
    setManagedRowLock(audioCheckbox, !!inputDataManagedLocks.audio);
  }
  if (systemAudioCheckbox) {
    const micOn = !!(audioCheckbox && audioCheckbox.checked) || !!inputData.audio;
    const shouldLock = !!inputDataManagedLocks.systemAudio;
    systemAudioCheckbox.disabled = shouldLock || !micOn;
    setManagedRowLock(systemAudioCheckbox, shouldLock);
  }

  const locationCheckbox = document.getElementById('locationCheckbox');
  if (locationCheckbox) {
    locationCheckbox.disabled = !!inputDataManagedLocks.location;
    setManagedRowLock(locationCheckbox, !!inputDataManagedLocks.location);
  }
}

/**
 * The whole location card is hidden unless the server says the feature is on.
 * Gating in the client alone would be a Firebase uid compiled into a shipped
 * binary; this way widening the rollout is one server constant.
 */
function applyLocationFeatureVisibility() {
  const card = document.getElementById('locationCard');
  if (card) card.classList.toggle('hidden', !locationFeatureEnabled);
}

/**
 * Tells permissions.js the grant is worth checking. It waits for this rather
 * than checking on the startup sweep: until the flag arrives the main process
 * has nothing to check and answers `disabled`.
 *
 * `capturing` travels in the event instead of being read off the checkbox,
 * because the flag is resolved several statements before the checkboxes are
 * synced — a listener reading the DOM would see the previous session's state.
 * A DOM event rather than a direct call: permissions.js already imports this
 * module, so the reverse would close a require cycle.
 */
function notifyLocationFeatureState(capturing) {
  document.dispatchEvent(new CustomEvent('location-feature-changed', {
    detail: { enabled: locationFeatureEnabled, capturing: !!capturing }
  }));
}

function isLocationFeatureEnabled() {
  return locationFeatureEnabled;
}

// What the web app's setup flow needs to describe the recording sources.
function getCaptureSourceSettings() {
  return {
    inputData: { ...inputData },
    managedLocks: { ...inputDataManagedLocks },
    locationFeatureEnabled
  };
}

function emitCaptureStateUpdated() {
  document.dispatchEvent(new CustomEvent('capture-state-updated'));
}

function isScreenEffectivelyEnabled() {
  return !!inputData.screen && !!hasScreenCapturePermission();
}

function isWindowsEffectivelyEnabled() {
  return !!inputData.windows && !!hasWindowsPermission();
}

/**
 * Say why App masking is inert, in place of the dimmed card's tooltip.
 *
 * The panel can be opened on the masking section alone, where a greyed-out card
 * and a tooltip nobody hovers is the whole screen.
 */
function setMaskingDependencyNote(isBlocked, screenEnabled, windowsEnabled) {
  const note = document.getElementById('appMaskingDependencyNote');
  if (!note) return;

  note.classList.toggle('hidden', !isBlocked);
  if (!isBlocked) return;

  const missing = [];
  if (!screenEnabled) missing.push('Screenshare');
  if (!windowsEnabled) missing.push('Active applications');
  note.textContent = `App masking needs ${missing.join(' and ')} turned on with permission granted. Until then these rules are not applied.`;
}

function refreshCaptureDependentVisibility() {
  const audioCard = document.getElementById('microphonePermissionsCard');
  const appMaskingCard = document.getElementById('appMaskingCard');
  const dimClass = ['opacity-50'];

  const setDimmed = (el, isDimmed, tooltip = '') => {
    if (!el) return;
    dimClass.forEach((className) => {
      el.classList.toggle(className, isDimmed);
    });
    el.classList.toggle('capture-dimmed-card', isDimmed);
    if (isDimmed && tooltip) {
      el.title = tooltip;
    } else {
      el.removeAttribute('title');
    }
  };

  if (!isCaptureReadinessReady()) {
    setDimmed(audioCard, false);
    setDimmed(appMaskingCard, false);
    setMaskingDependencyNote(false);
    return;
  }

  const screenEnabled = isScreenEffectivelyEnabled();
  const windowsEnabled = isWindowsEffectivelyEnabled();

  const bothRequiredMsg = 'Both Screenshare and Active applications must be enabled for this feature to work.';
  const maskingBlocked = !screenEnabled || !windowsEnabled;
  setDimmed(audioCard, !screenEnabled && !windowsEnabled);
  setDimmed(appMaskingCard, maskingBlocked, bothRequiredMsg);
  setMaskingDependencyNote(maskingBlocked, screenEnabled, windowsEnabled);
}



// Function to check and update app version. Remembered per account: every
// account that signs in on this computer gets settings.app written once per version.
async function checkAndUpdateAppVersion(userId) {
  if (!userId) return;
  const currentVersion = packageInfo.version;
  const storageKey = `lastAppVersion:${userId}`;
  let lastVersion = null;
  try {
    lastVersion = localStorage.getItem(storageKey);
    // The per-computer marker of earlier builds says nothing about this account.
    localStorage.removeItem('lastAppVersion');
  } catch (_) {}

  if (lastVersion !== currentVersion) {
    try {
      const platformInfo = await ipcRenderer.invoke('get-platform-info');
      // Signed out or switched account meanwhile: the save would go to someone else.
      if (getAuth().currentUser?.uid !== userId) return;
      await saveUserSettings('app', {
        version: currentVersion,
        osPlatform: platformInfo?.os_name ?? window.electronAPI?.platform ?? 'unknown',
        osRelease: platformInfo?.os_version ?? 'unknown'
      }, { quiet: true });
      localStorage.setItem(storageKey, currentVersion);
    } catch (error) {
      console.error('Error updating app version:', error);
    }
  }
}

// Initialize settings management
function initializeSettings(onSettingsUpdate, showBlockingSpinner, hideBlockingSpinner, viewNavigator) {
  loadUserSettingsCallback = onSettingsUpdate;
  showSpinner = showBlockingSpinner;
  hideSpinner = hideBlockingSpinner;
  navigateToView = viewNavigator;

  // Set up Firestore listener for user settings
  const auth = getAuth();
  if (auth.currentUser) {
    const userId = auth.currentUser.uid;
    setupSettingsListener(userId);
    checkAndUpdateAppVersion(userId);
  } else {
    // Add auth state listener
    auth.onAuthStateChanged((user) => {
      if (user) {
        const userId = user.uid;
        setupSettingsListener(userId);
        checkAndUpdateAppVersion(userId);
      } else {
        stopSettingsListener();
      }
    });
  }
  
  // Set up version click handler
  setupVersionClickHandler();
  // Keep capture-dependent UI in sync with permission + toggle state changes.
  setupCaptureStateListener();
  // Note: Screen capture toggle behavior and permission issue handling are in permissions.js

  // Set up Gemini API key listeners
  setupGeminiApiKeyListeners();
  // Set up OpenAI-compatible config listeners
  setupOpenAICompatibleListeners();
  setupBundledModelSection();
  // Set up hotkey configuration UI
  setupHotkeyConfiguration();
  setupLogTimeHotkeyConfiguration();
  // Set up test local processing button
  setupTestLocalProcessing();

  setupSystemAudioDependency();
  // Set up app exclusions listeners
  setupAppExclusionsListeners();
  setupSaveCaptureDataListeners();
  setupClientTelemetryListeners();

  // Set up Wayland detection
  setupWaylandDetection();
  setupLinuxAutostartListeners();
  
  refreshCaptureDependentVisibility();
}
// Note: Screen capture checkbox behavior is now handled in permissions.js


function setupCaptureStateListener() {
  document.addEventListener('capture-state-updated', () => {
    recomputeSystemAudioDependency();
    refreshCaptureDependentVisibility();
  });
}

async function handleCaptureToggleIntent(type, enabled) {
  if (!type || typeof enabled !== 'boolean') {
    return { success: false, reverted: false };
  }

  if (inputDataManagedLocks[type]) {
    return { success: false, reverted: true, managed: true };
  }

  // Already set (the setup flow turning on a source the system has not allowed
  // yet): nothing to save, only the permission to ask for again.
  if (inputData[type] === enabled) {
    return { success: true, reverted: false };
  }

  const nextPartial = { [type]: enabled };
  const previousInputData = { ...inputData };

  inputData[type] = enabled;
  // Meeting audio depends on microphone. Turning microphone off always forces meeting audio off.
  if (type === 'audio' && !enabled && inputData.systemAudio) {
    inputData.systemAudio = false;
    nextPartial.systemAudio = false;
  }

  try {
    await saveUserSettings('inputData', { ...nextPartial, __partial: true });
    ipcRenderer.send('updateInputDataSettings', nextPartial);
    refreshCaptureDependentVisibility();
    emitCaptureStateUpdated();
    return { success: true, reverted: false };
  } catch (error) {
    console.error(`Error saving ${type} toggle state:`, error);
    inputData = previousInputData;
    refreshCaptureDependentVisibility();
    emitCaptureStateUpdated();
    return { success: false, reverted: true };
  }
}

// Helper function to update screenshots container visibility
function updateScreenshotsContainerVisibility(show) {
  // No-op: screenshots/local processing row removed
}

function formatAppVersionLabel(disabled) {
  const version = `v${packageInfo.version}`;
  return disabled ? `${version} · updates paused` : version;
}

// Hidden: 7 clicks on the version label pauses auto-update for 7 days.
function setupVersionClickHandler() {
  const versionElement = document.querySelector('#appVersion');
  if (!versionElement) return;

  try {
    versionElement.textContent = formatAppVersionLabel(false);
    versionElement.classList.add('select-none');
  } catch (error) {
    versionElement.textContent = 'v?.?.?';
    return;
  }

  ipcRenderer.invoke('auto-update:get-disabled').then((state) => {
    if (state?.disabled) versionElement.textContent = formatAppVersionLabel(true);
  }).catch(() => {});

  let clickCount = 0;
  let clickTimer = null;
  versionElement.addEventListener('click', async () => {
    clickCount += 1;
    if (clickTimer) clearTimeout(clickTimer);
    clickTimer = setTimeout(() => { clickCount = 0; }, 2000);
    if (clickCount < 7) return;
    clickCount = 0;

    try {
      const state = await ipcRenderer.invoke('auto-update:toggle-disabled');
      versionElement.textContent = formatAppVersionLabel(!!state?.disabled);
      if (state?.message) {
        showBanner(state.message, { title: 'DoneThat', id: 'auto-update-disabled' });
      }
    } catch (error) {
      console.error('Failed to toggle auto-update:', error);
    }
  });
}

// Set up Firestore listener for user settings
function setupSettingsListener(userId) {
  // Stop any existing listener
  stopSettingsListener(false);
  
  const userDoc = doc(db, 'settings', userId);
  
  // Set up real-time listener
  settingsUnsubscribe = onSnapshot(userDoc, (doc) => {
    if (doc.exists()) {
      // Call the callback to update UI with new settings
      if (loadUserSettingsCallback) {
        loadUserSettingsCallback();
      }
    } else {
        // Handle case where settings doc doesn't exist (e.g., new user)
    }
  }, (error) => {
    console.error("Error listening to settings changes:", error);
    // Check if the error is likely auth-related
    if (error.code === 'permission-denied' || error.code === 'unauthenticated') {
        console.warn('Firestore settings listener failed due to auth error. Attempting token refresh...');
        logAnalyticsEvent('firestore_listener_auth_error', { error_code: error.code });
        // Attempt to refresh the token
        refreshAuthToken().catch(refreshError => {
            console.error("Error attempting token refresh after listener failure:", refreshError);
        });
    }
    // Note: The listener might automatically retry after a successful refresh,
    // or might need to be explicitly restarted depending on Firestore SDK behavior.
  });
}

// Stop the settings listener
function stopSettingsListener(resetManagedState = true) {
  if (settingsUnsubscribe) {
    settingsUnsubscribe();
    settingsUnsubscribe = null;
  }

  if (!resetManagedState) return;

  managedAppSettings = null;
  lastManagedSettingsSignature = null;
  inputDataManagedLocks = {
    windows: false,
    audio: false,
    systemAudio: false,
    screen: false,
    location: false
  };
  llmManagedLocks.gemini = false;
  llmManagedLocks.openAICompatible = false;
  llmManagedLocks.bundled = false;
  renderBundledModelSection();
  // Server-driven, so it cannot outlive the session that reported it: main
  // would otherwise keep scanning on the last-seen value after logout.
  locationFeatureEnabled = false;
  applyLocationFeatureVisibility();
  notifyLocationFeatureState(false);
  applyManualPausePolicy(null);
  try { ipcRenderer.send('updateLocationFeatureEnabled', false); } catch (_) {}
  try { ipcRenderer.send('updateOnboardingHold', { hold: false, uid: null, requestedAt: Date.now() }); } catch (_) {}
  try { ipcRenderer.send('apply-managed-app-settings', null); } catch (_) {}
  // Same reasoning as locationFeatureEnabled above: the holiday belongs to the
  // session that reported it. Left set, a previous user's vacation would keep
  // suppressing recording for the next login until settings resync.
  try { ipcRenderer.send('updateHoliday', null); } catch (_) {}
  try { ipcRenderer.send('updateDayEndTime', null); } catch (_) {}
}

/**
 * Load user settings from Firebase
 */
async function loadUserSettings() {
  if (!getAuth().currentUser) return;

  try {
    const requestedAt = Date.now();
    const requestedForUid = getAuth().currentUser?.uid || null;
    const result = await getUserSettingsFunction();
    await updateSettingsUI(result.data, { requestedAt, requestedForUid });
    return result;

  } catch (error) {
    console.error("Error loading settings:", error);
  }
}

/**
 * Save user settings to Firebase.
 *
 * `quiet` is for writes the app makes on its own (version, timezone): the user did not ask
 * for them, so they neither cover the screen with the spinner nor raise an error banner.
 */
async function saveUserSettings(type, value, { quiet = false } = {}) {
  if (!getAuth().currentUser) return;

  if (!quiet) showSpinner();

  try {
    let settingsData = {};

    if (type === 'appExclusions') {
      settingsData.capture = { appExclusions: Array.isArray(value) ? value : [] };
      logAnalyticsEvent('settings_updated', {
        type: 'appExclusions',
        count: settingsData.capture.appExclusions.length
      });
    } else if (type === 'screenshots') {
      settingsData.storeScreenshots = value;
      logAnalyticsEvent('settings_updated', {
        type: 'screenshots',
        enabled: value
      });
    } else if (type === 'inputData') { // Renamed type
      // Support partial updates to avoid clobbering concurrent permission states
      if (value && value.__partial) {
        try {
          const result = await getUserSettingsFunction();
          const current = result?.data?.inputData || {};
          const partial = { ...value };
          delete partial.__partial;
          const merged = {
            windows: partial.windows != null ? !!partial.windows : (current.windows != null ? !!current.windows : true),
            audio: partial.audio != null ? !!partial.audio : (current.audio != null ? !!current.audio : false),
            systemAudio: partial.systemAudio != null ? !!partial.systemAudio : (current.systemAudio != null ? !!current.systemAudio : false),
            screen: partial.screen != null ? !!partial.screen : (current.screen != null ? !!current.screen : true),
            location: partial.location != null ? !!partial.location : (current.location != null ? !!current.location : false)
          };
          settingsData.inputData = merged;
          logAnalyticsEvent('settings_updated', {
            type: 'inputData',
            windows: merged.windows,
            audio: merged.audio,
            screen: merged.screen,
            mode: 'partial-merge'
          });
        } catch (mergeErr) {
          console.warn('Partial inputData merge failed, falling back to local value:', mergeErr);
          const fallback = { ...value };
          delete fallback.__partial;
          settingsData.inputData = {
            windows: fallback.windows != null ? !!fallback.windows : true,
            audio: fallback.audio != null ? !!fallback.audio : false,
            systemAudio: fallback.systemAudio != null ? !!fallback.systemAudio : false,
            screen: fallback.screen != null ? !!fallback.screen : true,
            location: fallback.location != null ? !!fallback.location : false
          };
          logAnalyticsEvent('settings_updated', {
            type: 'inputData',
            windows: settingsData.inputData.windows,
            audio: settingsData.inputData.audio,
            screen: settingsData.inputData.screen,
            mode: 'partial-fallback'
          });
        }
      } else {
        const fullValue = {
          windows: value.windows != null ? !!value.windows : false,
          audio: value.audio != null ? !!value.audio : false,
          systemAudio: value.systemAudio != null ? !!value.systemAudio : false,
          screen: value.screen != null ? !!value.screen : true,
          location: value.location != null ? !!value.location : false
        };
        settingsData.inputData = fullValue;
        logAnalyticsEvent('settings_updated', {
          type: 'inputData',
          windows: fullValue.windows,
          audio: fullValue.audio,
          systemAudio: fullValue.systemAudio,
          screen: fullValue.screen,
          mode: 'full'
        });
      }
    } else if (type === 'app') { // Add handling for 'app' type
      settingsData.app = value; // value should be { version: '...', osPlatform: '...', osRelease: '...' }
      logAnalyticsEvent('settings_updated', {
        type: 'app',
        version: value.version,
        osPlatform: value.osPlatform, // Updated field name
        osRelease: value.osRelease   // Added field
      });
    } else if (type === 'timezone') {
      settingsData.timezone = value;
      logAnalyticsEvent('settings_updated', {
        type: 'timezone',
        timezone: value
      });
    }


    // Check if we need to include OS info (only when saving other settings, not app)
    if (type !== 'app') {
      try {
        // Get the latest settings to have the current stored values
        const result = await getUserSettingsFunction();
        const settings = result.data;
        
        const platformInfo = await ipcRenderer.invoke('get-platform-info');
        const localOSPlatform = platformInfo?.os_name ?? window.electronAPI?.platform;
        const localOSRelease = platformInfo?.os_version;
        const storedOSPlatform = settings?.app?.osPlatform;
        const storedOSRelease = settings?.app?.osRelease;
        
        // Check if OS values are different
        if ((localOSPlatform && localOSPlatform !== storedOSPlatform) ||
            (localOSRelease && localOSRelease !== storedOSRelease)) {
          
          // Include app data in this settings update
          settingsData.app = {
            version: settings?.app?.version || packageInfo.version, // Keep existing version
            osPlatform: localOSPlatform || storedOSPlatform,
            osRelease: localOSRelease || storedOSRelease
          };
        }
      } catch (error) {
        // Non-critical error, just log it
        console.warn('Could not check OS info during settings update:', error);
      }
    }

    await updateUserSettingsFunction(settingsData);

  } catch (error) {
    logAnalyticsEvent('settings_update_error', {
      type: type,
      error_code: error.code,
      error_message: error.message
    });
    console.error("Error saving settings:", error);
    if (!quiet) showBanner(`Error saving settings: ${error.message}`, { title: 'Settings', sticky: true });
    throw error; // Re-throw error so UI can react (e.g., revert input)
  } finally {
    if (!quiet) hideSpinner();
  }
}

/**
 * Push the account's app masking rules into the desktop's effective list.
 *
 * The rules are a user setting now, edited in the web dashboard; main keeps the
 * merged copy (user rules plus whatever the organization enforces on top) in its
 * own store because capture has to read them synchronously on every screenshot.
 *
 * On the first run of a build that syncs, rules that only ever existed on this
 * machine are uploaded instead of being overwritten by an empty server value —
 * without that, updating the app would silently unmask whatever the user had
 * masked here.
 */
async function syncAppExclusionsFromSettings(settingsExclusions, managedConfig) {
  // A "fixed" policy replaces the member's list outright, and main already wrote
  // the organization's entries to the store when it applied the policy. Pushing
  // the user's own rules here would only be rejected.
  if (isManagedValue(managedConfig) && managedConfig.mode === MANAGED_LIST_MODE_FIXED) return;

  const fromSettings = Array.isArray(settingsExclusions) ? settingsExclusions : [];

  try {
    const migrated = await ipcRenderer.invoke('get-app-exclusions-migrated');
    if (!migrated?.migrated) {
      const local = await ipcRenderer.invoke('get-app-exclusions');
      // Rules that cannot be read are not "none": saving the account's list over them
      // would lose them. The next run tries again.
      if (!local?.success) return;
      const localExclusions = Array.isArray(local.exclusions) ? local.exclusions : [];

      if (localExclusions.length > 0) {
        // Union, not "server wins": rules may have been added in the web app
        // while this machine still ran a build that kept its own list, and
        // whichever side we dropped would be a mask the user thinks is on.
        const seen = new Set(fromSettings.map((entry) => (entry?.appName || '').trim().toLowerCase()));
        const merged = fromSettings.concat(
          localExclusions.filter((entry) => {
            const name = (entry?.appName || '').trim().toLowerCase();
            if (!name || seen.has(name)) return false;
            seen.add(name);
            return true;
          })
        );

        if (merged.length !== fromSettings.length) {
          await saveUserSettings('appExclusions', merged);
          await ipcRenderer.invoke('set-app-exclusions-migrated');
          return;
        }
      }
      await ipcRenderer.invoke('set-app-exclusions-migrated');
    }
  } catch (error) {
    console.warn('App exclusion migration check failed:', error);
  }

  try {
    await ipcRenderer.invoke('save-app-exclusions', fromSettings);
  } catch (error) {
    console.error('Error applying app exclusions from settings:', error);
  }
}

async function updateSettingsUI(settings, { requestedAt = null, requestedForUid = null } = {}) {
  const nextManagedAppSettings = normalizeAppSettings(settings?.appSettings || null);
  managedAppSettings = nextManagedAppSettings;
  applyManualPausePolicy(nextManagedAppSettings.recording.manualPauseEnabled);
  pushManagedSettingsToMain();

  if (typeof applySaveCaptureManagedConfig === 'function') {
    await applySaveCaptureManagedConfig(nextManagedAppSettings.capture.saveCaptureData);
    if (managedAppSettings !== nextManagedAppSettings) return;
  }
  await applyManagedLocalProcessingSettings(nextManagedAppSettings.localProcessing);
  if (managedAppSettings !== nextManagedAppSettings) return;

  // Handle screenshots setting
  if (settings && typeof settings.storeScreenshots === 'boolean') {
    const screenshotsCheckbox = document.getElementById('screenshotsCheckbox');
    if (screenshotsCheckbox) {
      screenshotsCheckbox.checked = settings.storeScreenshots;
      // Show container if screenshots are enabled
      updateScreenshotsContainerVisibility(settings.storeScreenshots);
    }
  }

  // Handle input data settings
  const loadedInputData = settings?.inputData || {};
  const prevInputData = { ...inputData };
  const managedInputData = nextManagedAppSettings.capture.inputData;
  inputDataManagedLocks = {
    windows: isManagedInputStateForced(managedInputData.windows),
    audio: isManagedInputStateForced(managedInputData.audio),
    systemAudio: isManagedInputStateForced(managedInputData.systemAudio),
    screen: isManagedInputStateForced(managedInputData.screen),
    location: isManagedInputStateForced(managedInputData.location)
  };

  // Use persisted user toggle state; permissions are tracked separately.
  // Defaults: screen=true, windows=true, systemAudio=false
  inputData = {
    windows: resolveInputDataValue(managedInputData.windows, loadedInputData.windows, true),
    audio: resolveInputDataValue(managedInputData.audio, loadedInputData.audio, false),
    systemAudio: resolveInputDataValue(managedInputData.systemAudio, loadedInputData.systemAudio, false),
    screen: resolveInputDataValue(managedInputData.screen, loadedInputData.screen, true),
    location: resolveInputDataValue(managedInputData.location, loadedInputData.location, false)
  };

  // Forward the server's rollout flag to main. Left in the renderer it would
  // stop here, which is exactly what pushManagedSettingsToMain() exists to
  // prevent for the managed settings next to it.
  locationFeatureEnabled = settings?.features?.location === true;
  ipcRenderer.send('updateLocationFeatureEnabled', locationFeatureEnabled);
  applyLocationFeatureVisibility();

  // New accounts hold recording until setup is finished. Only an explicit true
  // holds; main orders snapshots by `requestedAt`, keeps a "start recording"
  // release for the rest of the session and lets go by itself once
  // `holdRecordingUntil` passes on this machine's clock.
  // An answer for an account that has since signed out says nothing about the
  // one signed in now.
  if (!requestedForUid || requestedForUid === getAuth().currentUser?.uid) {
    const holdUntil = settings?.onboarding?.holdRecordingUntil;
    ipcRenderer.send('updateOnboardingHold', {
      hold: settings?.onboarding?.holdRecording === true,
      until: Number.isFinite(holdUntil) ? holdUntil : null,
      uid: requestedForUid,
      requestedAt
    });
  }

  if (isWaylandLinuxSession()) {
    const wasEnabled = !!inputData.windows;
    inputData.windows = false;
    if (wasEnabled || loadedInputData.windows === true) {
      ensureWaylandWindowsSettingPersisted();
    }
  }

  // Compute and send only changed flags to main to avoid clobbering
  const delta = {};
  if (prevInputData.windows !== inputData.windows) delta.windows = inputData.windows;
  if (prevInputData.audio !== inputData.audio) delta.audio = inputData.audio;
  if (prevInputData.systemAudio !== inputData.systemAudio) delta.systemAudio = inputData.systemAudio;
  if (prevInputData.screen !== inputData.screen) delta.screen = inputData.screen;
  if (prevInputData.location !== inputData.location) delta.location = inputData.location;
  
  if (Object.keys(delta).length > 0) {
    console.log('[Settings] sending updateInputDataSettings delta:', delta);
    ipcRenderer.send('updateInputDataSettings', delta);
  }

  const audioCheckbox = document.getElementById('audioCheckbox');
  const systemAudioCheckbox = document.getElementById('systemAudioCheckbox');
  const screenCheckbox = document.getElementById('screenCheckbox');
  const windowsCheckbox = document.getElementById('windowsCheckbox');

  if (windowsCheckbox) windowsCheckbox.checked = inputData.windows;
  if (audioCheckbox) audioCheckbox.checked = inputData.audio; 
  if (screenCheckbox) screenCheckbox.checked = inputData.screen;
  if (systemAudioCheckbox) {
    systemAudioCheckbox.checked = inputData.systemAudio;
  }
  const locationCheckbox = document.getElementById('locationCheckbox');
  if (locationCheckbox) locationCheckbox.checked = inputData.location;

  notifyLocationFeatureState(inputData.location);

  applyInputDataManagedLockUI();
  try { recomputeSystemAudioDependency(); } catch (_) {}

  const captureIntervalMinutes = normalizeCaptureIntervalMinutes(settings?.capture?.intervalMinutes);
  ipcRenderer.send('updateCaptureInterval', captureIntervalMinutes);

  await syncAppExclusionsFromSettings(
    settings?.capture?.appExclusions,
    nextManagedAppSettings.capture.appExclusions
  );


  // Handle workhours setting
  if (settings && settings.workhours) {
    workhours = {
      start: settings.workhours.start || "00:00",
      end: settings.workhours.end || "23:59"
    };
  } else {
    // Use defaults if not set
    workhours = { start: "00:00", end: "23:59" };
  }
  
  // Send workhours to main process
  ipcRenderer.send('updateWorkhours', workhours);
  
  // Handle timezone setting
  let fetchedTimezone = "UTC"; // Default to UTC if not set
  if (settings && settings.timezone) {
    fetchedTimezone = settings.timezone;
  } else {
    // No timezone in settings, try to add the local one
    // Don't check for updates as that's also done in webapp
    try {
      const systemTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (systemTimezone) {
        fetchedTimezone = systemTimezone;
        // Save the system timezone to user settings
        saveUserSettings('timezone', systemTimezone, { quiet: true }).catch(error => {
          console.error("Error saving system timezone:", error);
        });
        console.log(`No timezone in settings. Adding local timezone: ${systemTimezone}`);
      }
    } catch (error) {
      console.error("Could not determine system timezone:", error);
    }
  }
  userTimezone = fetchedTimezone; // Store the fetched timezone

  // Handle workdays
  const defaultWorkdays = [0, 1, 2, 3, 4, 5, 6]; // Every day, as on the backend
  let loadedWorkdays = defaultWorkdays;
  let applyWorkdays = true;
  if (settings && Array.isArray(settings.workdays)) {
    const raw = settings.workdays;
    const validWorkdays = raw.filter(
      (day) => typeof day === 'number' && day >= 0 && day <= 6
    );
    if (raw.length === 0) {
      loadedWorkdays = [];
    } else if (validWorkdays.length === 0) {
      applyWorkdays = false;
    } else {
      loadedWorkdays = [...new Set(validWorkdays)];
    }
  }

  if (applyWorkdays) {
    workdays = loadedWorkdays;
    ipcRenderer.send('updateWorkdays', workdays);
  }

  // Handle holiday window. Unlike workdays there is no "ambiguous -> skip"
  // guard: a missing or malformed holiday can only ever mean "not on holiday",
  // which keeps recording on, so clearing is always the safe direction.
  ipcRenderer.send('updateHoliday', settings?.holiday ?? null);

  // Day end (org policy already applied by the server). Finish day pauses until
  // it; null means unset and falls back to work hours or 03:00 in main.
  ipcRenderer.send('updateDayEndTime', settings?.dayEndTime ?? null);

  // "Workday Ended" OS notification; unset means show.
  ipcRenderer.send('updateDesktopWorkdayEnded', settings?.notifications?.desktopWorkdayEnded !== false);

  updateSettingsReady(true);
  refreshCaptureDependentVisibility();
  emitCaptureStateUpdated();
}



// Disable "Meeting audio" unless microphone is enabled
function setupSystemAudioDependency() {
  const audioCheckbox = document.getElementById('audioCheckbox');
  const systemAudioCheckbox = document.getElementById('systemAudioCheckbox');
  if (!systemAudioCheckbox) return;

  const applyState = () => {
    const micOn = !!(audioCheckbox && audioCheckbox.checked) || !!inputData.audio;
    systemAudioCheckbox.disabled = !!inputDataManagedLocks.systemAudio || !micOn;
    systemAudioCheckbox.title = micOn
      ? 'Meeting audio is controlled by your setting and permission state'
      : 'Enable microphone in settings to capture meeting audio';
  };

  // Initial application
  applyState();
  
  // React to microphone toggle changes
  if (audioCheckbox) {
    audioCheckbox.addEventListener('change', applyState);
  }
}

function recomputeSystemAudioDependency() {
  const systemAudioCheckbox = document.getElementById('systemAudioCheckbox');
  if (!systemAudioCheckbox) return;

  const audioCheckbox = document.getElementById('audioCheckbox');
  const micOn = !!(audioCheckbox && audioCheckbox.checked) || !!inputData.audio;
  systemAudioCheckbox.disabled = !!inputDataManagedLocks.systemAudio || !micOn;
  systemAudioCheckbox.title = micOn
    ? 'Meeting audio is controlled by your setting and permission state'
    : 'Enable microphone in settings to capture meeting audio';
  applyInputDataManagedLockUI();
}

async function getLocalProcessingStateSummary() {
  try {
    const result = await ipcRenderer.invoke('get-local-processing-state');
    if (result?.success && result.state) {
      return result.state;
    }
  } catch (_) {}

  return {
    gemini: { hasKey: false, keySource: null },
    openAICompatible: { endpoint: null, model: null, hasApiKey: false, keySource: null }
  };
}

async function applyManagedLocalProcessingSettings(localProcessing) {
  const geminiSection = document.getElementById('geminiSettingsSection');
  const openAiSection = document.getElementById('openAiCompatibleSettingsSection');
  const llmSettingsCard = document.getElementById('llmSettingsCard');
  const geminiApiKeyInput = document.getElementById('geminiApiKeyInput');
  const toggleGeminiKeyBtn = document.getElementById('toggleGeminiKeyBtn');
  const clearGeminiKeyBtn = document.getElementById('clearGeminiKeyBtn');
  const openaiEndpointInput = document.getElementById('openaiEndpointInput');
  const openaiModelInput = document.getElementById('openaiModelInput');
  const openaiApiKeyInput = document.getElementById('openaiApiKeyInput');
  const toggleOpenaiKeyBtn = document.getElementById('toggleOpenaiKeyBtn');
  const clearOpenaiConfigBtn = document.getElementById('clearOpenaiConfigBtn');
  const localProcessingState = await getLocalProcessingStateSummary();

  const geminiManaged = isManagedValue(localProcessing?.gemini);
  const openAiManaged = isManagedValue(localProcessing?.openAICompatible);
  const llmManaged = geminiManaged || openAiManaged;
  llmManagedLocks.gemini = llmManaged;
  llmManagedLocks.openAICompatible = llmManaged;
  llmManagedLocks.bundled = llmManaged;
  refreshBundledModelSection();

  setManagedCardLock(llmSettingsCard, llmManaged);
  setManagedCardLock(geminiSection, llmManaged);
  setManagedCardLock(openAiSection, llmManaged);

  if (geminiApiKeyInput) geminiApiKeyInput.disabled = llmManaged;
  if (toggleGeminiKeyBtn) toggleGeminiKeyBtn.disabled = llmManaged;
  if (clearGeminiKeyBtn) clearGeminiKeyBtn.disabled = llmManaged;

  if (openaiEndpointInput) openaiEndpointInput.disabled = llmManaged;
  if (openaiModelInput) openaiModelInput.disabled = llmManaged;
  if (openaiApiKeyInput) openaiApiKeyInput.disabled = llmManaged;
  if (toggleOpenaiKeyBtn) toggleOpenaiKeyBtn.disabled = llmManaged;
  if (clearOpenaiConfigBtn) clearOpenaiConfigBtn.disabled = llmManaged;

  if (geminiManaged && geminiApiKeyInput) {
    const config = localProcessing.gemini;
    let hasKey = false;
    if (config.enabled === false) {
      hasKey = false;
    } else if (isManagedValue(config.apiKey)) {
      hasKey = !!config.apiKey;
    } else {
      hasKey = !!localProcessingState?.gemini?.hasKey;
    }
    geminiApiKeyInput.type = 'password';
    geminiApiKeyInput.value = hasKey ? MASKED_SECRET : '';
  } else if (!geminiManaged && geminiApiKeyInput) {
    const hasKey = !!localProcessingState?.gemini?.hasKey;
    geminiApiKeyInput.type = 'password';
    geminiApiKeyInput.value = hasKey ? MASKED_SECRET : '';
  }

  if (openAiManaged) {
    const config = localProcessing.openAICompatible;
    if (config.enabled === false) {
      if (openaiEndpointInput) openaiEndpointInput.value = '';
      if (openaiModelInput) openaiModelInput.value = '';
      if (openaiApiKeyInput) {
        openaiApiKeyInput.type = 'password';
        openaiApiKeyInput.value = '';
      }
    } else {
      const currentConfig = localProcessingState?.openAICompatible || null;

      const endpointValue = isManagedValue(config.endpoint) ? config.endpoint : (currentConfig?.endpoint || '');
      const modelValue = isManagedValue(config.model) ? config.model : (currentConfig?.model || '');
      const hasApiKey = isManagedValue(config.apiKey)
        ? !!config.apiKey
        : !!currentConfig?.hasApiKey;

      if (openaiEndpointInput) openaiEndpointInput.value = endpointValue;
      if (openaiModelInput) openaiModelInput.value = modelValue;
      if (openaiApiKeyInput) {
        openaiApiKeyInput.type = 'password';
        openaiApiKeyInput.value = hasApiKey ? MASKED_SECRET : '';
      }
    }
  } else if (!openAiManaged) {
    const config = localProcessingState?.openAICompatible || null;
    if (openaiEndpointInput) openaiEndpointInput.value = config?.endpoint || '';
    if (openaiModelInput) openaiModelInput.value = config?.model || '';
    if (openaiApiKeyInput) {
      openaiApiKeyInput.type = 'password';
      openaiApiKeyInput.value = config?.hasApiKey ? MASKED_SECRET : '';
    }
  }
}



const BYTES_PER_MB = 1000 * 1000;

function formatMegabytes(bytes) {
  return Math.round((Number(bytes) || 0) / BYTES_PER_MB).toLocaleString();
}

function formatModelSize(bytes) {
  return `${((Number(bytes) || 0) / (1000 * BYTES_PER_MB)).toFixed(1)} GB`;
}

function getDownloadPercent(status) {
  if (!status?.totalBytes) return 0;
  return Math.min(100, Math.floor((status.receivedBytes / status.totalBytes) * 100));
}

function describeBundledModelState(summary) {
  const status = summary.status || {};
  switch (status.state) {
    case 'downloading':
      return `Downloading… ${getDownloadPercent(status)}% (${formatMegabytes(status.receivedBytes)} of ${formatMegabytes(status.totalBytes)} MB)`;
    case 'verifying':
      return 'Verifying download…';
    case 'deleting':
      return 'Deleting…';
    case 'ready':
      return '';
    case 'error':
      return 'Download failed · turn on to try again';
    default:
      return status.receivedBytes > 0
        ? `Download paused at ${formatMegabytes(status.receivedBytes)} of ${formatMegabytes(status.totalBytes)} MB · turn on to resume`
        : '';
  }
}

function setElementHidden(element, hidden) {
  if (element) element.classList.toggle('hidden', !!hidden);
}

// Turned on but without a usable model, cycles are lost instead of going to the cloud.
function getBundledModelNotice(summary, state) {
  if (bundledModelDeleteArmed && state === 'ready') {
    return summary.enabled
      ? `Delete the downloaded model? ${BUNDLED_NOT_PROCESSED_NOTICE}`
      : 'Delete the downloaded model? You can download it again later.';
  }
  if (summary.enablePending && (state === 'downloading' || state === 'verifying')) {
    return 'Captures keep using your current processing until the download is finished and verified.';
  }
  if (!summary.enabled || state === 'ready') return null;
  if (state === 'downloading' || state === 'verifying') {
    return "The on-device model is on. Captures won't be processed until the download is finished and verified.";
  }
  return `The on-device model is on but not downloaded. ${BUNDLED_NOT_PROCESSED_NOTICE}`;
}

function disarmBundledModelDelete() {
  bundledModelDeleteArmed = false;
  clearTimeout(bundledModelDeleteArmTimer);
  bundledModelDeleteArmTimer = null;
}

function showBundledModelError(message) {
  const errorEl = document.getElementById('bundledModelError');
  if (!errorEl) return;
  errorEl.textContent = message || '';
  setElementHidden(errorEl, !message);
}

const BUNDLED_UNSUPPORTED_TEXT = {
  platform: 'The on-device model is not available on Linux.',
  memory: 'The on-device model needs at least 8 GB of memory.'
};
const BUNDLED_ALTERNATIVE_TEXT = 'You can run a model yourself (for example with Ollama or LM Studio) and connect it under OpenAI-compatible API above.';

// Unsupported devices see the section greyed out with a pointer to running their own model.
function renderBundledModelUnavailable(summary) {
  const body = document.getElementById('bundledModelBody');
  const unavailable = document.getElementById('bundledModelUnavailable');
  const checkbox = document.getElementById('bundledModelCheckbox');
  const unsupported = !summary.supported;
  body?.classList.toggle('managed-locked-card', unsupported);
  setElementHidden(unavailable, !unsupported);
  if (!unsupported) return false;

  if (unavailable) {
    const reason = BUNDLED_UNSUPPORTED_TEXT[summary.unsupportedReason] || 'The on-device model is not available on this computer.';
    unavailable.textContent = `${reason} ${BUNDLED_ALTERNATIVE_TEXT}`;
  }
  if (checkbox) {
    checkbox.checked = false;
    checkbox.disabled = true;
  }
  const info = document.getElementById('bundledModelInfo');
  if (info) info.textContent = '';
  ['bundledModelProgress', 'bundledModelStatusRow', 'bundledModelCancelBtn', 'bundledModelDeleteBtn', 'bundledModelNotice', 'bundledModelError']
    .forEach((id) => setElementHidden(document.getElementById(id), true));
  const stateText = document.getElementById('bundledModelStateText');
  if (stateText) stateText.textContent = '';
  return true;
}

function renderBundledModelSection() {
  const section = document.getElementById('bundledModelSettingsSection');
  if (!section) return;
  const summary = bundledModelSummary;
  if (!summary) {
    setElementHidden(section, true);
    return;
  }
  setElementHidden(section, false);
  if (renderBundledModelUnavailable(summary)) return;

  const status = summary.status || {};
  const state = status.state || 'absent';
  const managed = !!summary.managed || llmManagedLocks.bundled;
  const info = document.getElementById('bundledModelInfo');
  const checkbox = document.getElementById('bundledModelCheckbox');
  const progress = document.getElementById('bundledModelProgress');
  const progressTrack = document.getElementById('bundledModelProgressTrack');
  const progressBar = document.getElementById('bundledModelProgressBar');
  const statusRow = document.getElementById('bundledModelStatusRow');
  const stateText = document.getElementById('bundledModelStateText');
  const cancelBtn = document.getElementById('bundledModelCancelBtn');
  const deleteBtn = document.getElementById('bundledModelDeleteBtn');
  const notice = document.getElementById('bundledModelNotice');

  if (state !== 'ready') disarmBundledModelDelete();
  setManagedCardLock(section, managed);

  if (info && summary.model) {
    const size = formatModelSize(summary.model.sizeBytes);
    info.textContent = `${summary.model.name || summary.model.fileName} · ${state === 'ready' ? size : `${size} download`}`;
  }
  if (checkbox) {
    // Turning on without a downloaded model starts the download; turning off cancels it.
    checkbox.checked = !!summary.enabled || !!summary.enablePending;
    checkbox.disabled = managed || bundledModelBusy || state === 'deleting';
  }

  const percent = getDownloadPercent(status);
  setElementHidden(progress, state !== 'downloading');
  if (progressBar) progressBar.style.width = `${percent}%`;
  if (progressTrack) progressTrack.setAttribute('aria-valuenow', String(percent));
  const stateDescription = describeBundledModelState(summary);
  if (stateText) stateText.textContent = stateDescription;
  setElementHidden(statusRow, !stateDescription);

  setElementHidden(cancelBtn, state !== 'downloading');
  if (cancelBtn) cancelBtn.disabled = managed || bundledModelBusy;
  setElementHidden(deleteBtn, state !== 'ready');
  if (deleteBtn) {
    deleteBtn.disabled = bundledModelBusy;
    deleteBtn.textContent = bundledModelDeleteArmed ? 'confirm delete' : 'delete';
  }

  const noticeText = getBundledModelNotice(summary, state);
  if (notice) notice.textContent = noticeText || '';
  setElementHidden(notice, !noticeText);

  showBundledModelError(state === 'error' ? status.error : null);
}

function applyBundledModelResult(result) {
  if (result?.success) {
    bundledModelSummary = result;
    renderBundledModelSection();
    return true;
  }
  renderBundledModelSection();
  showBundledModelError(result?.error || 'Something went wrong. Please try again.');
  return false;
}

async function refreshBundledModelSection() {
  try {
    const result = await ipcRenderer.invoke('localModel:get-status');
    if (result?.success) bundledModelSummary = result;
  } catch (error) {
    console.error('Error loading on-device model status:', error);
  }
  renderBundledModelSection();
}

async function runBundledModelAction(channel, payload) {
  if (bundledModelBusy) return false;
  bundledModelBusy = true;
  showBundledModelError(null);
  renderBundledModelSection();
  try {
    const result = await ipcRenderer.invoke(channel, payload);
    bundledModelBusy = false;
    return applyBundledModelResult(result);
  } catch (error) {
    console.error(`Error running ${channel}:`, error);
    bundledModelBusy = false;
    return applyBundledModelResult({ success: false, error: error?.message });
  }
}

function setupBundledModelSection() {
  const section = document.getElementById('bundledModelSettingsSection');
  if (!section) return;

  ipcRenderer.on('localModel:status', (status) => {
    if (!bundledModelSummary || !status) return;
    const wasPending = !!bundledModelSummary.enablePending;
    bundledModelSummary = { ...bundledModelSummary, status };
    renderBundledModelSection();
    // Main turns the setting on (or drops the request) when the download ends.
    if (wasPending && BUNDLED_DOWNLOAD_END_STATES.has(status.state)) refreshBundledModelSection();
  });
  // Cancelling is turning the toggle off: the download stops and the partial file stays for resume.
  document.getElementById('bundledModelCancelBtn')?.addEventListener('click', () => {
    runBundledModelAction('localModel:set-enabled', { enabled: false });
  });
  document.getElementById('bundledModelDeleteBtn')?.addEventListener('click', async () => {
    if (!bundledModelDeleteArmed) {
      bundledModelDeleteArmed = true;
      bundledModelDeleteArmTimer = setTimeout(() => {
        disarmBundledModelDelete();
        renderBundledModelSection();
      }, BUNDLED_DELETE_CONFIRM_MS);
      renderBundledModelSection();
      return;
    }
    disarmBundledModelDelete();
    if (await runBundledModelAction('localModel:delete')) {
      logAnalyticsEvent('local_model_deleted', {});
    }
  });
  document.getElementById('bundledModelCheckbox')?.addEventListener('change', async (event) => {
    const enabled = !!event.target.checked;
    const needsDownload = enabled && bundledModelSummary?.status?.state !== 'ready';
    if (await runBundledModelAction('localModel:set-enabled', { enabled })) {
      if (needsDownload) logAnalyticsEvent('local_model_download_started', {});
      logAnalyticsEvent(enabled ? 'local_model_enabled' : 'local_model_disabled', {});
    }
  });

  refreshBundledModelSection();
}

// Set up Gemini API key listeners
function setupGeminiApiKeyListeners() {
  const geminiApiKeyInput = document.getElementById('geminiApiKeyInput');
  const toggleGeminiKeyBtn = document.getElementById('toggleGeminiKeyBtn');
  const clearGeminiKeyBtn = document.getElementById('clearGeminiKeyBtn');
  let hasStoredKey = false;
  let isShowing = false;
  let storedKeyCached = '';
  
  if (geminiApiKeyInput) {
    // On mount, check if a key exists and show masked
    (async () => {
      try {
        const state = await getLocalProcessingStateSummary();
        hasStoredKey = !!state?.gemini?.hasKey;
        storedKeyCached = '';
        if (llmManagedLocks.gemini) return;
        if (hasStoredKey) {
          geminiApiKeyInput.value = MASKED_SECRET;
          geminiApiKeyInput.type = 'password';
        }
      } catch (error) {
        console.error('Error checking Gemini API key:', error);
      }
    })();
    
    // If user focuses and currently masked, temporarily reveal only when toggled via button
    geminiApiKeyInput.addEventListener('focus', async () => {
      if (!isShowing && hasStoredKey) {
        // Keep masked on focus; do nothing
      }
    });
    
    // Save API key on blur
    geminiApiKeyInput.addEventListener('blur', async () => {
      if (llmManagedLocks.gemini) return;
      const raw = geminiApiKeyInput.value.trim();
      if (!isShowing && raw === MASKED_SECRET) {
        // Still masked, don't save
        return;
      }
      const apiKey = raw;
      
      try {
        if (apiKey) {
          await ipcRenderer.invoke('save-gemini-api-key', apiKey);
          logAnalyticsEvent('gemini_api_key_saved', {
            has_key: true
          });
          hasStoredKey = true;
          storedKeyCached = apiKey;
          if (!isShowing) {
            geminiApiKeyInput.value = MASKED_SECRET;
            geminiApiKeyInput.type = 'password';
          }
        } else {
          await ipcRenderer.invoke('clear-gemini-api-key');
          logAnalyticsEvent('gemini_api_key_cleared', {
            has_key: false
          });
          hasStoredKey = false;
          storedKeyCached = '';
        }
      } catch (error) {
        console.error('Error saving Gemini API key:', error);
        showBanner(`Error saving API key: ${error.message}`, { title: 'Settings', sticky: true });
      }
    });
  }
  
  if (toggleGeminiKeyBtn) {
    toggleGeminiKeyBtn.addEventListener('click', () => {
      if (llmManagedLocks.gemini) return;
      const input = geminiApiKeyInput;
      if (input.type === 'password') {
        input.type = 'text';
        isShowing = true;
        // Populate with real key if field currently masked
        if (input.value === MASKED_SECRET) {
          // Always refetch to ensure fresh value
          ipcRenderer.invoke('get-gemini-api-key').then((res) => {
            if (res && res.success && res.apiKey) {
              hasStoredKey = true;
              storedKeyCached = res.apiKey;
              input.value = res.apiKey;
            } else {
              hasStoredKey = false;
              storedKeyCached = '';
              input.value = '';
            }
          }).catch(() => { input.value = ''; });
        }
        toggleGeminiKeyBtn.innerHTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
            <line x1="1" y1="1" x2="23" y2="23"></line>
          </svg>
        `;
      } else {
        input.type = 'password';
        isShowing = false;
        if (hasStoredKey) {
          input.value = MASKED_SECRET;
        }
        toggleGeminiKeyBtn.innerHTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
            <circle cx="12" cy="12" r="3"></circle>
          </svg>
        `;
      }
    });
  }
  
  if (clearGeminiKeyBtn) {
    clearGeminiKeyBtn.addEventListener('click', async () => {
      if (llmManagedLocks.gemini) return;
      try {
        await ipcRenderer.invoke('clear-gemini-api-key');
        geminiApiKeyInput.value = '';
        hasStoredKey = false;
        isShowing = false;
        storedKeyCached = '';
        logAnalyticsEvent('gemini_api_key_cleared', {
          has_key: false
        });
      } catch (error) {
        console.error('Error clearing Gemini API key:', error);
        showBanner(`Error clearing API key: ${error.message}`, { title: 'Settings', sticky: true });
      }
    });
  }
}

// Set up OpenAI-compatible config listeners
function setupOpenAICompatibleListeners() {
  const openaiEndpointInput = document.getElementById('openaiEndpointInput');
  const openaiModelInput = document.getElementById('openaiModelInput');
  const openaiApiKeyInput = document.getElementById('openaiApiKeyInput');
  const toggleOpenaiKeyBtn = document.getElementById('toggleOpenaiKeyBtn');
  const clearOpenaiConfigBtn = document.getElementById('clearOpenaiConfigBtn');
  let hasStoredConfig = false;
  let isShowingKey = false;
  let storedConfig = { endpoint: null, model: null, apiKey: null };

  if (openaiEndpointInput && openaiApiKeyInput) {
    // On mount, load existing config
    (async () => {
      try {
        const state = await getLocalProcessingStateSummary();
        if (state?.openAICompatible) {
          storedConfig = {
            endpoint: state.openAICompatible.endpoint || null,
            model: state.openAICompatible.model || null,
            apiKey: null
          };
          hasStoredConfig = !!(storedConfig.endpoint || storedConfig.model || state.openAICompatible.hasApiKey);
          if (llmManagedLocks.openAICompatible) return;
          if (storedConfig.endpoint) {
            openaiEndpointInput.value = storedConfig.endpoint;
          }
          if (storedConfig.model) {
            openaiModelInput.value = storedConfig.model;
          }
          if (state.openAICompatible.hasApiKey) {
            openaiApiKeyInput.value = MASKED_SECRET;
            openaiApiKeyInput.type = 'password';
          }
        }
      } catch (error) {
        console.error('Error loading OpenAI-compatible config:', error);
      }
    })();

    // Save config on blur for all fields
    const saveConfig = async () => {
      if (llmManagedLocks.openAICompatible) return;
      const endpoint = openaiEndpointInput.value.trim();
      const model = openaiModelInput.value.trim();
      const rawApiKey = openaiApiKeyInput.value.trim();

      let apiKey = null;
      let preserveApiKey = false;
      if (!isShowingKey && rawApiKey === MASKED_SECRET) {
        preserveApiKey = true;
      } else if (rawApiKey) {
        apiKey = rawApiKey;
      }

      try {
        if (endpoint || model || apiKey || preserveApiKey) {
          await ipcRenderer.invoke('save-openai-compatible-config', { endpoint, model, apiKey, preserveApiKey });
          logAnalyticsEvent('openai_config_saved', {
            has_endpoint: !!endpoint,
            has_model: !!model,
            has_key: !!(apiKey || preserveApiKey)
          });
          hasStoredConfig = true;
          storedConfig = {
            endpoint,
            model,
            apiKey: preserveApiKey ? storedConfig.apiKey : apiKey
          };
          if ((apiKey || preserveApiKey) && !isShowingKey) {
            openaiApiKeyInput.value = MASKED_SECRET;
            openaiApiKeyInput.type = 'password';
          }
        } else {
          await ipcRenderer.invoke('clear-openai-compatible-config');
          logAnalyticsEvent('openai_config_cleared', {});
          hasStoredConfig = false;
          storedConfig = { endpoint: null, model: null, apiKey: null };
        }
      } catch (error) {
        console.error('Error saving OpenAI-compatible config:', error);
        showBanner(`Error saving configuration: ${error.message}`, { title: 'Settings', sticky: true });
      }
    };

    openaiEndpointInput.addEventListener('blur', saveConfig);
    openaiModelInput.addEventListener('blur', saveConfig);
    openaiApiKeyInput.addEventListener('blur', saveConfig);
  }

  if (toggleOpenaiKeyBtn) {
    toggleOpenaiKeyBtn.addEventListener('click', () => {
      if (llmManagedLocks.openAICompatible) return;
      const input = openaiApiKeyInput;
      if (input.type === 'password') {
        input.type = 'text';
        isShowingKey = true;
        // Populate with real key if field is currently masked
        if (input.value === MASKED_SECRET) {
          ipcRenderer.invoke('get-openai-compatible-config').then((res) => {
            const config = res?.success ? (res.config || {}) : {};
            storedConfig = config;
            hasStoredConfig = !!(config.endpoint || config.model || config.apiKey);
            input.value = config.apiKey || '';
          }).catch(() => {
            input.value = '';
          });
        }
        toggleOpenaiKeyBtn.innerHTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
            <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
            <line x1="1" y1="1" x2="23" y2="23"></line>
          </svg>
        `;
      } else {
        input.type = 'password';
        isShowingKey = false;
        if (hasStoredConfig && storedConfig.apiKey) {
          input.value = MASKED_SECRET;
        }
        toggleOpenaiKeyBtn.innerHTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
            <circle cx="12" cy="12" r="3"></circle>
          </svg>
        `;
      }
    });
  }

  if (clearOpenaiConfigBtn) {
    clearOpenaiConfigBtn.addEventListener('click', async () => {
      if (llmManagedLocks.openAICompatible) return;
      try {
        await ipcRenderer.invoke('clear-openai-compatible-config');
        openaiEndpointInput.value = '';
        openaiModelInput.value = '';
        openaiApiKeyInput.value = '';
        hasStoredConfig = false;
        isShowingKey = false;
        storedConfig = { endpoint: null, model: null, apiKey: null };
        logAnalyticsEvent('openai_config_cleared', {});
      } catch (error) {
        console.error('Error clearing OpenAI-compatible config:', error);
        showBanner(`Error clearing configuration: ${error.message}`, { title: 'Settings', sticky: true });
      }
    });
  }
}

module.exports = {
  initializeSettings,
  loadUserSettings,
  saveUserSettings,
  handleCaptureToggleIntent,
  isLocationFeatureEnabled,
  getCaptureSourceSettings,
  applyLocationFeatureVisibility
};

// --- Hotkey configuration ---
function setupHotkeyConfiguration() {
  const input = document.getElementById('hotkeyLetterInput');
  const cmdCap = document.getElementById('hotkeyCmdCap');
  const shiftCap = document.getElementById('hotkeyShiftCap');
  if (!input || !cmdCap || !shiftCap) return;
  const isWayland = isWaylandLinuxSession();

  try { cmdCap.textContent = (window.electronAPI.platform === 'darwin' ? 'Cmd' : 'Ctrl'); } catch (_) {}

  if (isWayland) {
    input.disabled = true;
    input.classList.add('text-gray-400', 'cursor-not-allowed');
    input.classList.remove('text-gray-900', 'focus:ring-2', 'focus:ring-indigo-400');
    input.title = 'Global hotkeys are unavailable on Wayland sessions.';
    return;
  }

  // Load current from main
  ipcRenderer.invoke('hotkey:get').then((res) => {
    if (res && res.success) {
      try { input.value = (res.suffix || 'D'); } catch (_) {}
    }
  }).catch(() => {});

  // Sanitize input and save on blur
  input.addEventListener('input', (e) => {
    let v = String(e.target.value || '').toUpperCase();
    // Keep only last A-Z character
    const m = v.match(/[A-Z]/g);
    v = m ? m[m.length - 1] : '';
    e.target.value = v;
  });

  input.addEventListener('blur', async (e) => {
    const v = String(e.target.value || '').toUpperCase();
    if (!v || !/^[A-Z]$/.test(v)) {
      // Revert to current from main
      try {
        const res = await ipcRenderer.invoke('hotkey:get');
        if (res && res.success) {
          input.value = res.suffix || 'D';
        }
      } catch (_) {}
      return;
    }
    try {
      const res = await ipcRenderer.invoke('hotkey:set', { suffix: v });
      if (res && res.success) {
        input.value = res.suffix || v;
        logAnalyticsEvent('hotkey_updated', { suffix: res.suffix });
      }
    } catch (error) {
      console.error('Failed to set hotkey:', error);
    }
  });
}

// --- Log time hotkey configuration ---
// Unset by default; an empty field means no global hotkey is registered.
function setupLogTimeHotkeyConfiguration() {
  const input = document.getElementById('logTimeHotkeyLetterInput');
  const cmdCap = document.getElementById('logTimeHotkeyCmdCap');
  const shiftCap = document.getElementById('logTimeHotkeyShiftCap');
  const errorEl = document.getElementById('logTimeHotkeyError');
  const waylandNote = document.getElementById('waylandLogTimeHotkeyNote');
  if (!input || !cmdCap || !shiftCap) return;
  const isWayland = isWaylandLinuxSession();

  try { cmdCap.textContent = (window.electronAPI.platform === 'darwin' ? 'Cmd' : 'Ctrl'); } catch (_) {}

  const showError = (message) => {
    if (!errorEl) return;
    if (message) {
      errorEl.textContent = message;
      errorEl.classList.remove('hidden');
    } else {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }
  };

  if (isWayland) {
    input.disabled = true;
    input.classList.add('text-gray-400', 'cursor-not-allowed');
    input.classList.remove('text-gray-900', 'focus:ring-2', 'focus:ring-indigo-400');
    input.title = 'Global hotkeys are unavailable on Wayland sessions.';
    if (waylandNote) waylandNote.classList.remove('hidden');
    return;
  }

  ipcRenderer.invoke('log-time-hotkey:get').then((res) => {
    if (res && res.success) {
      try { input.value = res.suffix || ''; } catch (_) {}
    }
  }).catch(() => {});

  // Main clears this when the Don hotkey takes over the same letter.
  try {
    ipcRenderer.on('log-time-hotkey:updated', (payload) => {
      if (payload && payload.success) input.value = payload.suffix || '';
    });
  } catch (_) {}

  input.addEventListener('input', (e) => {
    showError('');
    let v = String(e.target.value || '').toUpperCase();
    const m = v.match(/[A-Z]/g);
    v = m ? m[m.length - 1] : '';
    e.target.value = v;
  });

  input.addEventListener('blur', async (e) => {
    const v = String(e.target.value || '').toUpperCase();
    if (v && !/^[A-Z]$/.test(v)) {
      try {
        const res = await ipcRenderer.invoke('log-time-hotkey:get');
        if (res && res.success) input.value = res.suffix || '';
      } catch (_) {}
      return;
    }
    try {
      const res = await ipcRenderer.invoke('log-time-hotkey:set', { suffix: v });
      if (res && res.success) {
        showError('');
        input.value = res.suffix || '';
        logAnalyticsEvent('log_time_hotkey_updated', { suffix: res.suffix || '' });
      } else {
        showError((res && res.error) || 'Could not set that hotkey.');
        try {
          const current = await ipcRenderer.invoke('log-time-hotkey:get');
          if (current && current.success) input.value = current.suffix || '';
        } catch (_) {}
      }
    } catch (error) {
      console.error('Failed to set log time hotkey:', error);
    }
  });
}

// Set up app exclusions listeners
function setupAppExclusionsListeners() {
  const testBtn = document.getElementById('testAppExclusions');
  const testResult = document.getElementById('appExclusionsTestResult');
  const testIcon = document.getElementById('appExclusionsTestIcon');
  const testMessage = document.getElementById('appExclusionsTestMessage');
  const testScreenshots = document.getElementById('appExclusionsTestScreenshots');
  let testResultHideTimer = null;

  // Test button
  if (testBtn && testResult && testIcon && testMessage && testScreenshots) {
    testBtn.addEventListener('click', async () => {
      try {
        testBtn.disabled = true;
        testBtn.textContent = 'Testing...';
        testResult.classList.add('hidden');
        testScreenshots.innerHTML = '';
        if (testResultHideTimer) { 
          clearTimeout(testResultHideTimer); 
          testResultHideTimer = null; 
        }
        
        const result = await ipcRenderer.invoke('test-app-exclusions');
        const success = result && result.success;
        
        // Update test result display
        testIcon.innerHTML = success
          ? '<svg class="w-4 h-4 text-green-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>'
          : '<svg class="w-4 h-4 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';
        
        testResult.classList.remove('border-gray-300', 'border-green-200', 'border-red-200');
        testResult.classList.add(success ? 'border-green-200' : 'border-red-200');
        
        testMessage.textContent = result?.message || (success ? 'Test successful' : 'Test failed');
        
        // Display screenshot thumbnails if available
        if (success && result.screenshots && result.screenshots.length > 0) {
          result.screenshots.forEach((screenshot, index) => {
            const img = document.createElement('img');
            img.src = screenshot;
            img.className = 'max-w-[200px] max-h-[150px] border border-gray-300 rounded';
            img.alt = `Screenshot ${index + 1}`;
            testScreenshots.appendChild(img);
          });
        }
        
        testResult.classList.remove('hidden');
        // Auto-hide after 30 seconds (longer for screenshots)
        testResultHideTimer = setTimeout(() => {
          try { testResult.classList.add('hidden'); } catch (_) {}
          testResultHideTimer = null;
        }, 30000);
        
      } catch (error) {
        console.error('Error testing app exclusions:', error);
        
        testIcon.innerHTML = '<svg class="w-4 h-4 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';
        testResult.classList.remove('border-gray-300', 'border-green-200', 'border-red-200');
        testResult.classList.add('border-red-200');
        testMessage.textContent = `Error: ${error.message}`;
        testResult.classList.remove('hidden');
        // Auto-hide after 10 seconds
        testResultHideTimer = setTimeout(() => {
          try { testResult.classList.add('hidden'); } catch (_) {}
          testResultHideTimer = null;
        }, 10000);
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = 'Test';
      }
    });
  }
}

// Set up Wayland detection and show note if on Wayland
function setupWaylandDetection() {
  // Only check on Linux
  if (window.electronAPI.platform !== 'linux') return;
  
  const waylandNote = document.getElementById('waylandNote');
  const waylandMeetingAudioNote = document.getElementById('waylandMeetingAudioNote');
  const waylandHotkeyNote = document.getElementById('waylandHotkeyNote');
  const forcedOffNote = document.getElementById('waylandWindowsForcedOffNote');
  const windowsCheckbox = document.getElementById('windowsCheckbox');
  if (!waylandNote) return;
  
  // Check for Wayland via environment variables (standard detection methods)
  // WAYLAND_DISPLAY is set when running on Wayland
  // XDG_SESSION_TYPE is also commonly set to 'wayland' on Wayland sessions
  const isWayland = window.electronAPI.isWayland;
  
  if (isWayland) {
    waylandNote.classList.remove('hidden');
    if (waylandMeetingAudioNote) waylandMeetingAudioNote.classList.remove('hidden');
    if (waylandHotkeyNote) waylandHotkeyNote.classList.remove('hidden');
    if (forcedOffNote) forcedOffNote.classList.remove('hidden');
    if (windowsCheckbox) {
      windowsCheckbox.checked = false;
      windowsCheckbox.disabled = true;
    }
  } else {
    waylandNote.classList.add('hidden');
    if (waylandMeetingAudioNote) waylandMeetingAudioNote.classList.add('hidden');
    if (waylandHotkeyNote) waylandHotkeyNote.classList.add('hidden');
    if (forcedOffNote) forcedOffNote.classList.add('hidden');
    if (windowsCheckbox) {
      windowsCheckbox.disabled = !!inputDataManagedLocks.windows;
    }
  }
}

function ensureWaylandWindowsSettingPersisted() {
  if (!isWaylandLinuxSession() || waylandWindowsPersistInFlight) return;
  waylandWindowsPersistInFlight = true;
  saveUserSettings('inputData', { windows: false, __partial: true }, { quiet: true })
    .catch((error) => {
      console.error('Failed to persist Wayland windows disable state:', error);
    })
    .finally(() => {
      waylandWindowsPersistInFlight = false;
    });
}

function setupLinuxAutostartListeners() {
  if (window.electronAPI.platform !== 'linux') return;

  const section = document.getElementById('linuxAutostartSection');
  const checkbox = document.getElementById('linuxAutostartCheckbox');
  const status = document.getElementById('linuxAutostartStatus');
  const errorEl = document.getElementById('linuxAutostartError');
  if (!section || !checkbox) return;

  section.classList.remove('hidden');

  const renderState = (state) => {
    if (!state) return;
    checkbox.checked = !!state.enabled;
    if (status) {
      const filePath = state.filePath || '~/.config/autostart/donethat.desktop';
      const execPath = state.execPath || '';
      status.textContent = `Desktop file: ${filePath}${execPath ? ` | Exec: ${execPath} --no-sandbox` : ''}`;
      status.classList.remove('hidden');
    }
  };

  const setError = (message) => {
    if (!errorEl) return;
    if (message) {
      errorEl.textContent = message;
      errorEl.classList.remove('hidden');
    } else {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }
  };

  ipcRenderer.invoke('get-linux-autostart').then((result) => {
    if (result?.success) {
      renderState(result);
      setError(null);
    } else {
      setError(result?.error || 'Failed to load Linux autostart state');
    }
  }).catch((error) => {
    setError(error.message || 'Failed to load Linux autostart state');
  });

  checkbox.addEventListener('change', async () => {
    const enabled = !!checkbox.checked;
    try {
      const result = await ipcRenderer.invoke('set-linux-autostart', enabled);
      if (!result?.success) {
        checkbox.checked = !enabled;
        setError(result?.error || 'Failed to update Linux autostart');
        return;
      }
      renderState(result);
      setError(null);
    } catch (error) {
      checkbox.checked = !enabled;
      setError(error.message || 'Failed to update Linux autostart');
    }
  });
}

// Set up save capture data to folder toggle and path (same pattern as other main-process settings)
function setupSaveCaptureDataListeners() {
  const checkbox = document.getElementById('saveCaptureDataCheckbox');
  const pathSection = document.getElementById('saveCaptureDataPathSection');
  const pathInput = document.getElementById('saveCaptureDataPathInput');
  const saveCaptureSection = document.getElementById('saveCaptureDataSection');

  if (!checkbox || !pathSection || !pathInput) return;

  let saveCaptureManaged = false;

  async function loadSaveCaptureDataFromStore() {
    try {
      const { enabled, path } = await ipcRenderer.invoke('get-save-capture-data');
      if (saveCaptureManaged) return;
      checkbox.checked = !!enabled;
      pathSection.classList.toggle('hidden', !enabled);
      pathInput.value = path || 'Browse';
    } catch (error) {
      console.error('Error loading save capture data:', error);
    }
  }

  async function applyManagedSaveCaptureData(managedSaveCaptureData) {
    saveCaptureManaged = isManagedValue(managedSaveCaptureData);
    setManagedCardLock(saveCaptureSection || 'saveCaptureDataSection', saveCaptureManaged);

    if (saveCaptureManaged) {
      let currentConfig = null;
      try {
        currentConfig = await ipcRenderer.invoke('get-save-capture-data');
      } catch (_) {
        currentConfig = null;
      }
      const effectiveEnabled = isManagedValue(managedSaveCaptureData.enabled)
        ? !!managedSaveCaptureData.enabled
        : !!currentConfig?.enabled;
      const effectivePath = (isManagedValue(managedSaveCaptureData.path) && managedSaveCaptureData.path)
        ? managedSaveCaptureData.path
        : (currentConfig?.path || 'Browse');

      checkbox.checked = effectiveEnabled;
      pathSection.classList.toggle('hidden', !effectiveEnabled);
      pathInput.value = effectivePath;
      return;
    }

    await loadSaveCaptureDataFromStore();
  }

  applySaveCaptureManagedConfig = applyManagedSaveCaptureData;
  if (managedAppSettings) {
    applyManagedSaveCaptureData(managedAppSettings.capture.saveCaptureData);
  } else {
    loadSaveCaptureDataFromStore();
  }

  checkbox.addEventListener('change', () => {
    if (saveCaptureManaged) {
      checkbox.checked = !checkbox.checked;
      return;
    }
    pathSection.classList.toggle('hidden', !checkbox.checked);
    ipcRenderer.send('updateSaveCaptureData', checkbox.checked);
  });

  pathInput.addEventListener('click', async () => {
    if (saveCaptureManaged) return;
    try {
      const selected = await ipcRenderer.invoke('choose-capture-dump-folder');
      if (selected) {
        pathInput.value = selected;
        ipcRenderer.send('updateSaveCaptureDataPath', selected);
      }
    } catch (e) {
      console.error('Error choosing capture dump folder:', e);
    }
  });
}

function setupClientTelemetryListeners() {
  const checkbox = document.getElementById('clientTelemetryCheckbox');

  if (!checkbox) return;

  async function loadClientTelemetryFromStore() {
    try {
      const { enabled } = await ipcRenderer.invoke('get-client-telemetry');
      checkbox.checked = enabled !== false;
    } catch (error) {
      console.error('Error loading client telemetry setting:', error);
      checkbox.checked = true;
    }
  }

  loadClientTelemetryFromStore();

  checkbox.addEventListener('change', () => {
    ipcRenderer.send('updateClientTelemetry', checkbox.checked);
  });
}

// Set up test local processing button
function setupTestLocalProcessing() {
  const testBtn = document.getElementById('testLocalProcessing');
  const testResult = document.getElementById('localProcessingTestResult');
  const testIcon = document.getElementById('localProcessingTestIcon');
  const testMessage = document.getElementById('localProcessingTestMessage');
  let testResultHideTimer = null;

  if (!testBtn || !testResult || !testIcon || !testMessage) return;

  testBtn.addEventListener('click', async () => {
    // Prevent multiple simultaneous tests
    if (testBtn.disabled) return;
    
    try {
      // Disable button and update text
      testBtn.disabled = true;
      testBtn.setAttribute('disabled', 'disabled');
      testBtn.textContent = 'Testing...';
      testResult.classList.add('hidden');
      if (testResultHideTimer) { clearTimeout(testResultHideTimer); testResultHideTimer = null; }
      // No renderer-side timeout: the main process bounds the test run.
      if (bundledModelSummary?.enabled) {
        testIcon.innerHTML = '';
        testResult.classList.remove('border-gray-300', 'border-green-200', 'border-red-200');
        testResult.classList.add('border-gray-300');
        testMessage.textContent = 'Testing the on-device model. The first run loads the model and can take a couple of minutes.';
        testResult.classList.remove('hidden');
      }

      const result = await ipcRenderer.invoke('test-local-processing');
      const success = result && result.success;

      // Update test result display
      testIcon.innerHTML = success
        ? '<svg class="w-4 h-4 text-green-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"></path></svg>'
        : '<svg class="w-4 h-4 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';

      testResult.classList.remove('border-gray-300', 'border-green-200', 'border-red-200');
      testResult.classList.add(success ? 'border-green-200' : 'border-red-200');

      testMessage.textContent = result?.message || (success ? 'Success' : 'Failed');
      testResult.classList.remove('hidden');
      // Auto-hide after 10 seconds
      testResultHideTimer = setTimeout(() => {
        try { testResult.classList.add('hidden'); } catch (_) {}
        testResultHideTimer = null;
      }, 10000);

    } catch (error) {
      console.error('Error testing local processing:', error);

      testIcon.innerHTML = '<svg class="w-4 h-4 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';
      testResult.classList.remove('border-gray-300', 'border-green-200', 'border-red-200');
      testResult.classList.add('border-red-200');
      testMessage.textContent = `Error: ${error.message || 'Unknown error occurred'}`;
      testResult.classList.remove('hidden');
      // Auto-hide after 10 seconds
      testResultHideTimer = setTimeout(() => {
        try { testResult.classList.add('hidden'); } catch (_) {}
        testResultHideTimer = null;
      }, 10000);
    } finally {
      // Always reset button state after test completes
      testBtn.disabled = false;
      testBtn.removeAttribute('disabled');
      testBtn.textContent = 'Test';
    }
  });
}
