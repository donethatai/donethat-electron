// Suppress ONNX runtime warnings - must be set before any imports

process.env.ORT_LOGGING_LEVEL = '4'
process.env.ORT_LOGGING_VERBOSE = '0'

// Suppress GTK warnings/assertions on Linux (especially Fedora)
// This prevents "gtk_widget_get_scale_factor: assertion 'GTK_IS_WIDGET (widget)' failed" errors
if (process.platform === 'linux') {
  // Suppress GTK debug messages (prevents noisy assertion failures)
  if (!process.env.G_MESSAGES_DEBUG) {
    process.env.G_MESSAGES_DEBUG = ''
  }
  // Disable GTK CSS cache to avoid widget-related issues
  if (!process.env.GTK_DEBUG) {
    process.env.GTK_DEBUG = 'no-css-cache'
  }
  // Helps xdg-desktop-portal persist grants against a stable desktop file id.
  if (!process.env.DESKTOP_FILE_ID) {
    process.env.DESKTOP_FILE_ID = 'donethat.desktop'
  }
}

// Before anything opens a TLS connection: offer post-quantum key exchange.
require('./src-main/postQuantumTls').enablePostQuantumTls()

const { app, ipcMain, Tray, Menu, BrowserWindow, nativeImage, nativeTheme, screen, Notification, powerMonitor, globalShortcut, session, webContents } = require('electron')
const { createThemeController } = require('./src-main/theme')
const path = require('path')
const crypto = require('crypto')
const { autoUpdater } = require('electron-updater')
const log = require('electron-log')
const Sentry = require('@sentry/electron/main')
const { default: Store } = require('electron-store')
const {
  applyStartupGpuMitigation,
  createGpuCrashMitigator
} = require('./src-main/gpuCrashMitigation')
const {
  applyStartupNetworkServiceMitigation,
  createMainWindowLoadWatchdog
} = require('./src-main/networkServiceMitigation')
const {
  getAutoUpdateDisableState,
  isAutoUpdateDisabled,
  toggleAutoUpdateDisabled,
  describeAutoUpdateDisableState
} = require('./src-main/autoUpdateDisable')
const { AuthServer } = require('./src-main/auth-server')
const {
  getGoogleSignInUrl,
  getGoogleReauthUrl,
} = require('./src-main/firebase-functions-main')
const {
  markPortalReauthPending,
  markPortalSigninPending,
  handleDonethatUrl,
  handleAuthServerToken,
  parseWorkToolGrantUrl,
} = require('./src-main/auth-routing')

// Suppress Chromium GLib-GObject errors on Linux via command line switches
// These must be set before app.whenReady()
if (process.platform === 'linux') {
  // Set log level to FATAL only (3) to suppress ERROR level messages
  // Chromium log levels: 0=INFO, 1=WARNING, 2=ERROR, 3=FATAL
  // GLib assertion errors are logged as ERROR, so we need level 3 to suppress them
  app.commandLine.appendSwitch('log-level', '3')
  try {
    app.setDesktopName('donethat.desktop')
  } catch (_) {}
}

// Avoid macOS "Allow DoneThat to find devices on local networks?" from Chromium
// Cast/DIAL browsing. We don't use Cast. Do not add NSCameraUseContinuityCameraDeviceType
// to mac.extendInfo — that opts into iPhone Continuity Camera discovery and the same prompt.
// --disable-features is last-write-wins; merge extra features into this string.
app.commandLine.appendSwitch('disable-features', 'MediaRouter,DialMediaRouteProvider')
const {
  checkScreenCapturePermission: moduleCheckPermission,
  initScreenCapturePermissionHandling,
  getMacScreenAccessStatus,
  wasMacScreenPermissionAsked,
  stopLinuxScreenshotCommandForQuit
} = require('./src-main/captureScreenshots')
const { initWindowsPermissionHandling, checkPermissions: checkWindowsPermission } = require('./src-main/captureWindows')
const { checkMicrophonePermission } = require('./src-main/captureAudio')

const {
  startCaptureInterval,
  stopCaptureInterval,
  isCapturing,
  captureNow,
  clearAccountCaptureState,
  setCaptureInterval,
  initCapture,
  getInputDataSettings
} = require('./src-main/capture')
const { initState } = require('./src-main/main-state')
const { getScreenSources } = require('./src-main/screenCaptureSemaphore')
const { recordLog, recordSignal, restorePersistedTelemetry, flushTelemetryForShutdown } = require('./src-main/telemetry')
const linuxAutostart = require('./src-main/linuxAutostart')
const localModel = require('./src-main/localModel')
const { isLocalModelWorkerSentryEvent } = require('./src-main/localModel/sentryFilter')

const SENTRY_CHILD_PROCESS_EVENT_REASONS = new Set(['abnormal-exit', 'launch-failed', 'integrity-failure'])
const TRANSIENT_SENTRY_NETWORK_ERRORS = [
  'net::ERR_NETWORK_CHANGED',
  'net::ERR_CONNECTION_RESET',
  'ERR_NETWORK_CHANGED',
  'ERR_CONNECTION_RESET',
  'ECONNRESET'
]
const STARTUP_PHASE_BREADCRUMB_LIMIT = 24

let sentryStartupBreadcrumbsEnabled = false
const pendingStartupBreadcrumbs = []

function sanitizeStartupPhaseField(value) {
  if (value === undefined || value === null) return 'unknown'
  return String(value).slice(0, 120)
}

function addStartupSentryBreadcrumb(phase, fields) {
  try {
    Sentry.addBreadcrumb({
      category: 'startup',
      level: 'info',
      message: phase,
      data: fields
    })
  } catch (_) {}
}

function recordStartupPhase(phase, fields = {}) {
  const cleanFields = {}
  for (const [key, value] of Object.entries(fields || {})) {
    cleanFields[key] = sanitizeStartupPhaseField(value)
  }

  try { log.info(`startup:${phase}`, cleanFields) } catch (_) {}
  try { recordSignal(`startup_${phase}`, cleanFields) } catch (_) {}

  if (sentryStartupBreadcrumbsEnabled) {
    addStartupSentryBreadcrumb(phase, cleanFields)
    return
  }

  pendingStartupBreadcrumbs.push({ phase, fields: cleanFields })
  while (pendingStartupBreadcrumbs.length > STARTUP_PHASE_BREADCRUMB_LIMIT) {
    pendingStartupBreadcrumbs.shift()
  }
}

function enableStartupSentryBreadcrumbs() {
  sentryStartupBreadcrumbsEnabled = true
  for (const item of pendingStartupBreadcrumbs.splice(0)) {
    addStartupSentryBreadcrumb(item.phase, item.fields)
  }
}

recordStartupPhase('main_loaded', {
  platform: process.platform,
  arch: process.arch,
  argvCount: process.argv.length
})

function createConfigStore(phasePrefix = 'early_store') {
  try {
    recordStartupPhase(`${phasePrefix}_open_start`)
    return new Store({
      name: 'donethat-config',
      cwd: app.getPath('userData'),
      clearInvalidConfig: true
    })
  } catch (error) {
    recordStartupPhase(`${phasePrefix}_open_failed`, { error: error.message })
    log.warn('Unable to open config store:', error.message)
    return null
  }
}

const earlyConfigStore = createConfigStore()
recordStartupPhase('early_store_open_done', { opened: !!earlyConfigStore })
// Light/dark from the portal's last choice, applied before any window exists
// so the first paint is already in the right theme.
const themeController = createThemeController({ nativeTheme, store: earlyConfigStore, log })
try { themeController.restore() } catch (error) { log.warn('Unable to restore theme:', error.message) }
const gpuMitigationActive = applyStartupGpuMitigation({
  app,
  store: earlyConfigStore,
  log,
  platform: process.platform,
  argv: process.argv
})
recordStartupPhase('gpu_mitigation_checked', { active: gpuMitigationActive })
const gpuCrashMitigator = createGpuCrashMitigator({
  app,
  getStore: () => createConfigStore('gpu_mitigation_store'),
  log,
  recordSignal,
  platform: process.platform,
  argv: process.argv,
  alreadyDisabled: gpuMitigationActive,
  beforeRelaunch: () => {
    stopLinuxScreenshotCommandForQuit()
    shutdownLocalModelForQuit()
  }
})
recordStartupPhase('gpu_crash_mitigator_created')
const networkServiceMitigationActive = applyStartupNetworkServiceMitigation({
  app,
  store: earlyConfigStore,
  log,
  platform: process.platform,
  argv: process.argv
})
recordStartupPhase('network_service_mitigation_checked', { active: networkServiceMitigationActive })
const mainWindowLoadWatchdog = createMainWindowLoadWatchdog({
  app,
  getStore: () => createConfigStore('network_service_mitigation_store'),
  log,
  recordSignal,
  reportToSentry: (message, fields) => {
    Sentry.captureMessage(message, {
      level: 'warning',
      tags: { 'main_window.network_service_in_process': String(networkServiceMitigationActive) },
      contexts: { main_window_load: fields }
    })
  },
  platform: process.platform,
  argv: process.argv,
  alreadyMitigated: networkServiceMitigationActive,
  beforeRelaunch: () => {
    stopLinuxScreenshotCommandForQuit()
    shutdownLocalModelForQuit()
  }
})

function isTransientSentryNetworkError(event, hint) {
  const exceptionValues = event?.exception?.values || []
  const text = [
    event?.message,
    hint?.originalException?.message,
    hint?.originalException?.code,
    ...exceptionValues.flatMap(value => [
      value?.type,
      value?.value,
      value?.stacktrace?.frames?.map(frame => frame?.function || '').join(' ')
    ])
  ].filter(Boolean).join(' ')

  return TRANSIENT_SENTRY_NETWORK_ERRORS.some(errorText => text.includes(errorText))
}

function installChildProcessGoneReporting() {
  app.on('child-process-gone', (_event, details = {}) => {
    const type = String(details.type || 'Unknown')
    const reason = String(details.reason || 'unknown')
    const name = details.name ? String(details.name) : ''
    const serviceName = details.serviceName ? String(details.serviceName) : ''
    const exitCode = Number.isFinite(details.exitCode) ? details.exitCode : null
    const fields = {
      type,
      reason,
      exitCode: exitCode === null ? 'unknown' : String(exitCode),
      name,
      serviceName
    }

    log.warn('Electron child process exited', fields)
    recordSignal('electron-child-process-gone', fields)
    if (gpuCrashMitigator.handleChildProcessGone(details, fields)) return

    if (!SENTRY_CHILD_PROCESS_EVENT_REASONS.has(reason)) return

    const label = name || serviceName || type
    Sentry.captureMessage(`Electron child process exited: ${label} (${reason})`, {
      level: reason === 'abnormal-exit' ? 'warning' : 'fatal',
      tags: {
        'event.process': type,
        'exit.reason': reason,
        'electron.child_process.name': name || 'unknown',
        'electron.child_process.service_name': serviceName || 'unknown'
      },
      contexts: {
        electron_child_process: {
          type,
          reason,
          exitCode,
          name: name || undefined,
          serviceName: serviceName || undefined
        }
      }
    })
  })
}

recordStartupPhase('sentry_init_start')
Sentry.init({
  dsn: 'https://c133ed0231c60f905e847ccf2ce2dfc9@o4511426462285824.ingest.de.sentry.io/4511426468642896',
  release: `donethat@${app.getVersion()}`,
  attachScreenshot: false,
  sendDefaultPii: false,
  integrations: (defaultIntegrations) => defaultIntegrations.map((integration) => (
    integration.name === 'ChildProcess'
      ? Sentry.childProcessIntegration({ events: false })
      : integration
  )),
  getSessions: () => {
    if (!app.isReady()) return []
    return [session.defaultSession, session.fromPartition('persist:donethat')]
  },
  beforeSend(event, hint) {
    if (isTransientSentryNetworkError(event, hint)) {
      return null
    }

    // Its crash dumps can hold prompt text (screen text).
    if (isLocalModelWorkerSentryEvent(event, hint)) {
      return null
    }

    return event
  }
})
enableStartupSentryBreadcrumbs()
recordStartupPhase('sentry_init_done')
installChildProcessGoneReporting()

recordStartupPhase('child_process_reporting_installed')

// Safety net for a bug in @sentry/electron's handleScope (main/ipc.js), which
// calls `sentScope.breadcrumbs.pop()` without checking the array exists. A scope
// IPC message that arrives without a breadcrumbs array throws an uncaught
// TypeError in the main process. Electron's default behaviour is to show the
// "A JavaScript error occurred in the main process" dialog and keep running, so
// this never terminated the app — it just spammed users with the dialog.
// Swallow only that specific error (no dialog); for everything else reproduce
// Electron's default dialog, which our presence as a listener would suppress.
process.on('uncaughtException', (error) => {
  const stack = error && error.stack ? error.stack : ''
  const isSentryBreadcrumbCrash =
    error instanceof TypeError &&
    /reading 'pop'/.test(error.message || '') &&
    /@sentry[\\/]electron[\\/]main[\\/]ipc/.test(stack)

  if (isSentryBreadcrumbCrash) {
    console.warn('Suppressed @sentry/electron handleScope breadcrumbs crash:', error.message)
    return
  }

  // Everything else: reproduce Electron's default error dialog (app keeps running).
  console.error('Uncaught Exception:', error)
  const { dialog } = require('electron')
  dialog.showErrorBox(
    'A JavaScript error occurred in the main process',
    'Uncaught Exception:\n' + (error && error.stack ? error.stack : String(error))
  )
})

// Conditionally load liquid glass with fallback. This is intentionally lazy so
// the macOS native addon is not loaded during AppKit/Electron startup.
let liquidGlass = null;
let liquidGlassAvailable = false;
let liquidGlassLoadAttempted = false;

function loadLiquidGlass() {
  if (process.platform !== 'darwin') return false;
  if (liquidGlassLoadAttempted) return liquidGlassAvailable;
  liquidGlassLoadAttempted = true;

  try {
    // Support both ESM default and CJS export shapes
    const raw = require('electron-liquid-glass');
    liquidGlass = raw && raw.default ? raw.default : raw;
    liquidGlassAvailable = !!(liquidGlass && typeof liquidGlass.addView === 'function');
  } catch (e) {
    liquidGlassAvailable = false;
    console.warn('Liquid glass not available, using standard windows:', e.message);
  }

  return liquidGlassAvailable;
}

function applyLiquidGlass(win, opts = {}) {
  if (process.platform !== 'darwin') return false;
  if (!loadLiquidGlass()) return false;
  if (!liquidGlassAvailable || !liquidGlass || typeof liquidGlass.addView !== 'function') return false;
  if (!win || win.isDestroyed()) return false;
  try {
    const handle = win.getNativeWindowHandle();
    if (!handle || !Buffer.isBuffer(handle)) return false;
    const options = { cornerRadius: 16, tintColor: '#00000018', opaque: false, ...opts };
    const glassId = liquidGlass.addView(handle, options);
    if (typeof glassId === 'number' && glassId >= 0 && liquidGlass.unstable_setVariant) {
      try { liquidGlass.unstable_setVariant(glassId, 2); } catch (_) {}
    }
    return typeof glassId === 'number' && glassId >= 0;
  } catch (_) {
    return false;
  }
}

// Prevent multiple instances of the app so deep-link auth (donethat://?token=...)
// is always delivered back into the existing instance. This is important for
// Google SSO flows that return to a running app after the browser step.
recordStartupPhase('single_instance_lock_start')
const gotTheLock = app.requestSingleInstanceLock();
recordStartupPhase('single_instance_lock_done', { gotLock: gotTheLock })
if (!gotTheLock) {
  log.info('App already running - quitting this instance');
  app.quit();
  // Early exit
  return;
}


// Set up second-instance handler (only relevant in production)
if (true) {
  app.on('second-instance', (event, commandLine, workingDirectory) => {
    const url = commandLine.find(arg => arg.startsWith('donethat://'));
    if (url) openDonethatUrl(url);

    // Instead of showing a dialog, bring the existing window to foreground
    if (mainWindow) {
      // If window exists but is hidden, show it
      if (!mainWindow.isVisible()) {
        presentMainWindow();
      } else {
        // Focus the window to bring it to foreground
        restoreShowAndFocusMainWindow();
      }
    }
  });
}

// Handle macOS reactivation (when user clicks dock icon or reopens app)
app.on('activate', () => {
  log.info('App activated');
  // Open dashboard instead of showing tray dropdown
  try { navigateToView('dashboard') } catch (e) {}
});

// To show dev tools next to main window
let DEBUG = false
const PENDING_PERMISSION_POST_RESTART_FOCUS_KEY = 'pendingPermissionPostRestartFocus'
const PENDING_PERMISSION_POST_RESTART_FOCUS_TTL_MS = 10 * 60 * 1000
// Mirrors TRUSTED_PORTAL_ORIGIN in src/portal-preload.js.
const TRUSTED_PORTAL_ORIGIN = 'https://app.donethat.ai'

function isTrustedPortalOrigin(url) {
  if (!url) return false
  try {
    return new URL(url).origin === TRUSTED_PORTAL_ORIGIN
  } catch (e) {
    return false
  }
}

// Global hotkey configuration (suffix only, final character)
let HOTKEY_SUFFIX = 'D' // default
// Optional global hotkey for logging time. Empty means unset, which is the
// default: the feature is opt-in from Settings > App.
let LOG_TIME_HOTKEY_SUFFIX = ''
let lastRegisteredAccelerator = null;
let lastRegisteredLogTimeAccelerator = null;

/** @returns {string} a single A-Z character, or '' when the input is not one. */
function normalizeHotkeySuffix(raw) {
  const clean = String(raw || '').trim().slice(-1).toUpperCase();
  return /^[A-Z]$/.test(clean) ? clean : '';
}

function getHotkeyAccelerator() {
  const suffix = String(HOTKEY_SUFFIX || 'D').trim().slice(-1).toUpperCase();
  return `CommandOrControl+Shift+${suffix}`;
}

/** @returns {string|null} null when no log time hotkey is configured. */
function getLogTimeHotkeyAccelerator() {
  const suffix = normalizeHotkeySuffix(LOG_TIME_HOTKEY_SUFFIX);
  return suffix ? `CommandOrControl+Shift+${suffix}` : null;
}

/** @returns {string} '' when no log time hotkey is configured. */
function getLogTimeHotkeyLabel() {
  const suffix = normalizeHotkeySuffix(LOG_TIME_HOTKEY_SUFFIX);
  return suffix ? `${getHotkeyLabelPrefix()}+Shift+${suffix}` : '';
}

function getHotkeyLabelPrefix() {
  return process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
}

function getHotkeyLabel() {
  const suffix = String(HOTKEY_SUFFIX || 'D').trim().slice(-1).toUpperCase();
  return `${getHotkeyLabelPrefix()}+Shift+${suffix}`;
}

/** False when another app holds the accelerator, and on Wayland, which registers none. */
function isHotkeyRegistered() {
  try {
    return globalShortcut.isRegistered(getHotkeyAccelerator());
  } catch (_) {
    return false;
  }
}

function isWaylandLinuxSession() {
  if (process.platform !== 'linux') return false;
  return !!(process.env.WAYLAND_DISPLAY || (process.env.XDG_SESSION_TYPE && process.env.XDG_SESSION_TYPE.toLowerCase() === 'wayland'));
}

// A new account still in the web app's setup flow (onboardingHold.js).
function isOnboardingHeld() {
  return stateManager?.isOnboardingHoldActive?.() === true;
}

function registerGlobalShortcut() {
  try {
    if (isWaylandLinuxSession()) {
      return;
    }
    const accel = getHotkeyAccelerator();
    if (lastRegisteredAccelerator) {
      try { globalShortcut.unregister(lastRegisteredAccelerator); } catch (_) {}
    }
    const ok = globalShortcut.register(accel, () => {
      try {
        // Check if user is authenticated and has valid access before showing overlay
        if (!stateManager?.isAuthenticated()) {
          return;
        }
        if (!stateManager?.hasValidAccess()) {
          return;
        }
        
        if (!overlayWindow || overlayWindow.isDestroyed()) {
          createOverlayWindow();
        }
        if (!overlayWindow) return;
        if (overlayWindow.isVisible()) {
          hideOverlayWithoutFocusingMain();
        } else {
          showOverlayOnCurrentSpace();
        }
      } catch (e) {}
    });
    if (!ok) {
      log.warn('Failed to register global shortcut for Open Chat with', accel);
    } else {
      lastRegisteredAccelerator = accel;
    }
    return ok;
  } catch (e) {
    log.error('Error registering global shortcut:', e);
    return false;
  }
}

function registerLogTimeGlobalShortcut() {
  try {
    if (lastRegisteredLogTimeAccelerator) {
      try { globalShortcut.unregister(lastRegisteredLogTimeAccelerator); } catch (_) {}
      lastRegisteredLogTimeAccelerator = null;
    }
    if (isWaylandLinuxSession()) {
      return true;
    }
    const accel = getLogTimeHotkeyAccelerator();
    if (!accel) return true; // Unset by default: nothing to claim, not a failure.
    const ok = globalShortcut.register(accel, () => {
      try { triggerLogTime(); } catch (e) {}
    });
    if (!ok) {
      log.warn('Failed to register global shortcut for Log time with', accel);
    } else {
      lastRegisteredLogTimeAccelerator = accel;
    }
    return ok;
  } catch (e) {
    log.error('Error registering log time global shortcut:', e);
    return false;
  }
}

/**
 * Opens the embedded web app's log time entry, from the in-app shortcut or the
 * optional global hotkey.
 */
function triggerLogTime() {
  if (!stateManager?.isAuthenticated() || !stateManager?.hasValidAccess()) return;
  returnFocusToMainOnOverlayClose = false;
  hideOverlayWindow();
  restoreShowAndFocusMainWindow();
  try { mainWindow?.webContents.send('portal:log-time'); } catch (e) {}
}

/**
 * In-app keyboard shortcuts.
 *
 * Handled with `before-input-event` rather than a renderer keydown listener
 * because a key pressed inside the portal webview never reaches the host
 * document, and rather than `globalShortcut` because these must not fire while
 * another application is focused.
 *
 * `key` is matched against `input.key` with the primary modifier held (Cmd on
 * macOS, Ctrl elsewhere) plus Shift when the entry asks for it. The navigation
 * entries take Shift because the bare Cmd+letter combinations they would
 * otherwise want are copy, find and save - preventDefault here suppresses menu
 * accelerators too, so claiming them would break editing everywhere in the app.
 *
 * `view` is passed to the renderer's navigateToView, which deep-links the
 * embedded web app; `action` entries do something else instead.
 */
const APP_SHORTCUTS = [
  { id: 'shortcuts', key: '/', label: 'Keyboard shortcuts' },
  { id: 'settings', key: '-', label: 'Settings', view: 'portal-settings' },
  { id: 'log-time', key: 'l', label: 'Log time', action: 'log-time' },
  { id: 'home', key: 'h', shift: true, label: 'Home', view: 'home' },
  { id: 'calendar', key: 'c', shift: true, label: 'Calendar', view: 'calendar' },
  { id: 'tasks', key: 't', shift: true, label: 'Tasks', view: 'tasks' },
  { id: 'insights', key: 'i', shift: true, label: 'Insights', view: 'insights' }
];

function getAppShortcutLabel(shortcut) {
  const key = shortcut.key === '/' || shortcut.key === '-'
    ? shortcut.key
    : shortcut.key.toUpperCase();
  return `${getHotkeyLabelPrefix()}${shortcut.shift ? '+Shift' : ''}+${key}`;
}

/**
 * Everything the shortcuts overview lists, including keys owned elsewhere (the
 * global chat hotkey, the app menu, the chat window) so the panel is the one
 * place that answers "what can I press?".
 */
function getAppShortcutOverview() {
  const mod = getHotkeyLabelPrefix();
  const keysFor = (id) => {
    const shortcut = APP_SHORTCUTS.find((s) => s.id === id);
    return shortcut ? getAppShortcutLabel(shortcut) : '';
  };

  return [
    {
      title: 'Go to',
      items: APP_SHORTCUTS
        .filter((s) => s.view)
        .map((s) => ({ keys: getAppShortcutLabel(s), label: s.label }))
    },
    {
      title: 'Actions',
      items: [
        { keys: keysFor('log-time'), label: 'Log time' },
        // Handled by the web app itself, so it works in the browser too.
        { keys: `${mod}+K`, label: 'Search settings and pages' },
        {
          keys: getLogTimeHotkeyLabel() || 'Not set',
          label: 'Log time from anywhere',
          note: 'Pick your own letter',
          link: { label: 'Settings > App', view: 'app-settings' }
        },
        {
          keys: getHotkeyLabel(),
          label: 'Open or close Don',
          note: 'Pick your own letter',
          link: { label: 'Settings > App', view: 'app-settings' }
        },
        { keys: keysFor('shortcuts'), label: 'Keyboard shortcuts' }
      ]
    },
    {
      title: 'Don',
      items: [
        { keys: 'Enter', label: 'Send message' },
        { keys: 'Shift+Enter', label: 'New line' },
        { keys: 'Esc', label: 'Close Don' }
      ]
    },
    {
      title: 'Window',
      items: [
        { keys: `${mod}+W`, label: 'Close window' },
        { keys: `${mod}+Q`, label: 'Quit DoneThat' }
      ]
    }
  ];
}

function toggleShortcutsOverview() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  returnFocusToMainOnOverlayClose = false;
  hideOverlayWindow();
  restoreShowAndFocusMainWindow();
  try {
    mainWindow.webContents.send('shortcuts:toggle', { sections: getAppShortcutOverview() });
  } catch (e) {}
}

/** @returns {boolean} whether the key was consumed (so the default is suppressed). */
function runAppShortcut(input) {
  if (!input || input.type !== 'keyDown') return false;
  const primary = process.platform === 'darwin' ? input.meta : input.control;
  if (!primary || input.alt) return false;

  const key = String(input.key || '').toLowerCase();
  const shortcut = APP_SHORTCUTS.find((s) => s.key === key && !!s.shift === !!input.shift);
  if (!shortcut) return false;
  // The chat hotkey is user-configurable onto the same Cmd+Shift+<letter> shape.
  // Leave it to the global shortcut rather than shadowing the user's choice.
  if (shortcut.shift && key === String(HOTKEY_SUFFIX || '').toLowerCase()) return false;
  if (shortcut.shift && LOG_TIME_HOTKEY_SUFFIX && key === String(LOG_TIME_HOTKEY_SUFFIX).toLowerCase()) return false;

  if (shortcut.id === 'shortcuts') {
    toggleShortcutsOverview();
    return true;
  }

  // Swallow the key either way: falling through would hand Cmd+- to the zoom
  // handler on exactly the screens where the shortcut is not available yet.
  if (!stateManager?.isAuthenticated() || !stateManager?.hasValidAccess()) return true;

  returnFocusToMainOnOverlayClose = false;
  hideOverlayWindow();

  if (shortcut.action === 'log-time') {
    triggerLogTime();
    return true;
  }

  navigateToView(shortcut.view);
  return true;
}

function attachAppShortcuts(contents) {
  try {
    contents.on('before-input-event', (event, input) => {
      try {
        if (runAppShortcut(input)) event.preventDefault();
      } catch (e) {}
    });
  } catch (e) {}
}

// Every web contents, including the portal webview and the chat overlay, so the
// shortcuts work wherever focus happens to be.
app.on('web-contents-created', (_event, contents) => {
  attachAppShortcuts(contents);
});

// Update screenshot interval logic
let SCREENSHOT_INTERVAL_MINUTES = 5; // Default to 5 minutes for release
// Set interval based on whether it's development or production
if (!app.isPackaged) {
  SCREENSHOT_INTERVAL_MINUTES = 5; // Every minute for development
}
// Set interval in the capture module
setCaptureInterval(SCREENSHOT_INTERVAL_MINUTES);

let trayIconRecordingPath = path.join(
  __dirname,
  'resources',
  process.platform === 'win32'
    ? 'icon_recording.ico'
    : process.platform === 'darwin'
      ? 'icon_recording_inverse.png'
      : 'icon_recording.png'
)
let trayIconPausedPath = path.join(
  __dirname,
  'resources',
  process.platform === 'win32' ? 'icon_paused.ico' : process.platform === 'darwin' ? 'icon_paused_inverse.png' : 'icon_paused.png'
)
let notificationIconPath = path.join(
  __dirname,
  'resources',
  process.platform === 'darwin' ? 'icon.svg' : process.platform === 'win32' ? 'icon-launcher.ico' : 'icon-launcher.png'
)
// State module and variables
let stateManager = null
let tray = null
let trayIsRecording = null // last recording flag passed to updateTrayIcon; feeds the tray menu status line
let trayMenu = null // retain popped-up tray menu so GC can't reclaim it while open
let mainWindow = null

// Menu refresh machinery: keeps the application menu bar in sync with stateManager
// without ever calling setApplicationMenu() while a native menu is open (which tears
// down the open menu's backing model and crashes in views::MenuModelAdapter on Windows).
//
// The open-state flags below are ADVISORY: they let us avoid the crash window, but
// correctness must not depend on them ever clearing. A leaked flag (a menu dismissed
// without emitting its close event) is bounded by the watchdog to brief staleness
// rather than a permanent menu-bar freeze.
let trayMenuOpen = false
let menuBarOpen = false
let menuRefreshPending = false
let menuRefreshTimer = null
let menuRefreshWatchdog = null

// Longer than any plausible *continuous* menu interaction, so the watchdog never
// force-rebuilds a menu the user is actively using (which would re-trigger the crash).
// It only fires when an open flag has leaked.
const MENU_REFRESH_MAX_DEFER_MS = 25000

function isAnyMenuOpen() {
  return trayMenuOpen || menuBarOpen
}

function applyMenuRefresh() {
  if (isAnyMenuOpen()) {
    // A menu is on screen; defer the rebuild until it closes (advisory).
    menuRefreshPending = true
    if (!menuRefreshWatchdog) {
      menuRefreshWatchdog = setTimeout(() => {
        menuRefreshWatchdog = null
        // Any still-set flag has almost certainly leaked; force the rebuild.
        trayMenuOpen = false
        menuBarOpen = false
        if (menuRefreshPending) applyMenuRefresh()
      }, MENU_REFRESH_MAX_DEFER_MS)
    }
    return
  }
  if (menuRefreshWatchdog) {
    clearTimeout(menuRefreshWatchdog)
    menuRefreshWatchdog = null
  }
  menuRefreshPending = false
  rebuildApplicationMenu()
}

// Coalesce bursts (auth + recording + power events often fire together).
function refreshMenus() {
  if (menuRefreshTimer) return
  menuRefreshTimer = setTimeout(() => {
    menuRefreshTimer = null
    applyMenuRefresh()
  }, 50)
}

// Apply any refresh that was deferred while a menu was open.
function onMenuClosed() {
  if (menuRefreshPending) setImmediate(applyMenuRefresh)
}

// Build and pop up a fresh tray menu. Only one can be open at a time, so a boolean
// flag (not a counter) can't accumulate; a late close from a superseded menu is
// ignored because we only clear the flag for the menu that is still current.
function openTrayMenu({ trayHint = false, position } = {}) {
  const menu = buildContextMenu({ trayHint })
  trayMenu = menu // retain ref so GC can't reclaim it while open
  trayMenuOpen = true
  menu.once('menu-will-close', () => {
    if (trayMenu !== menu) return // superseded by a newer tray menu
    trayMenuOpen = false
    onMenuClosed()
  })
  // Windows silently skips the popup when the app can't take the foreground, so
  // only count the hint as shown once the menu actually opens.
  if (trayHint) {
    menu.once('menu-will-show', () => {
      try { overlayStore?.set(TRAY_HINT_SHOWN_KEY, true) } catch (_) {}
    })
  }
  // Electron throws if the position argument is passed but undefined.
  if (position) {
    tray.popUpContextMenu(menu, position)
  } else {
    tray.popUpContextMenu(menu)
  }
}

const TRAY_HINT_SHOWN_KEY = 'trayHintShown'
const TRAY_HINT_DELAY_MS = 300

// The first time the window is closed into the tray, pop the tray menu open once
// so the user sees where the app went. AppIndicator on Linux can't pop it up.
function maybeShowTrayHint() {
  if (process.platform === 'linux') return
  if (!overlayStore || overlayStore.get(TRAY_HINT_SHOWN_KEY)) return
  setTimeout(() => {
    if (app.isQuitting || overlayStore.get(TRAY_HINT_SHOWN_KEY)) return
    if (!tray || tray.isDestroyed()) return
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isVisible()) return
    const position = getTrayHintPosition()
    if (process.platform === 'win32' && !position) return
    try {
      openTrayMenu({ trayHint: true, position })
    } catch (e) {
      log.warn('Tray hint menu failed:', e?.message || e)
    }
  }, TRAY_HINT_DELAY_MS)
}

// Windows opens a tray menu at the cursor, which after closing the window is on
// the close button, so anchor it to the icon. macOS anchors to the icon itself.
function getTrayHintPosition() {
  if (process.platform !== 'win32') return undefined
  const bounds = tray.getBounds()
  if (!bounds || !bounds.width || !bounds.height) return undefined
  return { x: Math.round(bounds.x + bounds.width / 2), y: bounds.y }
}
let overlayWindow = null
let screenshotInterval = null
let startupMainWindowReady = false
let startupAuthCheckResolved = false
let startupIsAuthenticated = null
let startupUnauthedWindowShown = false
let startupPermissionWindowShown = false
let startupInputDataListenerRegistered = false
// Persist overlay position
let overlayStore = null
let savedOverlayPosition = null
let saveOverlayPositionDebounce = null
let overlayPositionUserSet = false
let overlayDisplayMetricsListener = null
let overlayResizeAnchorBottom = null
const OVERLAY_COLLAPSED_HEIGHT = 52
// Track update availability for Windows/Linux update button
let updateAvailable = false
let windowsUpdaterCacheWriteCheck = null
// True when running on Linux without process.env.APPIMAGE (e.g. an extracted
// AppImage or an env-stripping launcher). In that state electron-updater's
// AppImageUpdater can't perform an in-place update and throws "APPIMAGE env is
// not defined", so we disable autoDownload and offer a manual download instead.
let linuxAppImageUnavailable = false
const DESKTOP_NOTIFICATION_DEBOUNCE_MS = 8 * 60 * 60 * 1000
const desktopNotificationHistory = new Map()
/** Keep Notification objects referenced until close; otherwise GC removes them and click never fires (Electron/macOS). */
const activeDesktopNotifications = []

// Deep-link auth flow coordination
let pendingDeepLinkToken = null;
let rendererReadyForAuth = false;
// Suppress disruptive webview reloads during active auth attempts
let suppressWebviewReloadUntil = 0;
let suppressMainFocusAfterOverlayHideUntil = 0;
/** When true, closing overlay should leave/allow main window focus (opened from main). When false, suppress main focus so user returns to other app. */
let returnFocusToMainOnOverlayClose = false;

// Localhost server for OAuth callback
let authServer = null;
const AUTH_CALLBACK_TTL_MS = 10 * 60 * 1000;
const pendingAuthCallbacks = new Map();
// The sign-in screen prefetches its Google URL so the click opens the browser
// immediately. Reuse stays well inside the callback TTL so the user still has
// minutes left to finish in the browser.
const SHELL_GOOGLE_SIGNIN_REUSE_MS = 5 * 60 * 1000;
let shellGoogleSignIn = null;

function createAuthCallback(flow, requestCalendar = false) {
  const desktopState = crypto.randomBytes(32).toString('base64url');
  pendingAuthCallbacks.set(desktopState, {
    flow,
    requestCalendar: !!requestCalendar,
    expiresAt: Date.now() + AUTH_CALLBACK_TTL_MS
  });
  return desktopState;
}

function buildAuthRedirectUrl(port, desktopState) {
  const url = new URL(`http://localhost:${port}/auth`);
  url.searchParams.set('desktopState', desktopState);
  return url.toString();
}

function consumeAuthCallback(desktopState) {
  if (!desktopState || typeof desktopState !== 'string') return null;
  const pending = pendingAuthCallbacks.get(desktopState);
  pendingAuthCallbacks.delete(desktopState);
  if (!pending) return null;
  if (pending.expiresAt < Date.now()) return null;
  return pending;
}

function isExpectedAuthCallback(callbackState, token, googleTokens) {
  const isLinked = googleTokens?.action === 'linked' && googleTokens?.success === true;
  const hasGoogleTokens = !!googleTokens?.idToken;
  const hasToken = !!token;

  if (callbackState.flow === 'reauth') {
    return hasGoogleTokens;
  }

  if (callbackState.flow === 'portal-signin') {
    return callbackState.requestCalendar ? isLinked || hasToken : hasToken;
  }

  if (callbackState.flow === 'signin') {
    return hasToken;
  }

  return false;
}

// A work tool sign-in the browser handed over (donethat://worktool), waiting for the renderer.
let pendingWorkToolGrant = null;

/**
 * Takes a donethat:// link. A work tool grant goes to the portal, which confirms it as the account
 * signed in here; every other link goes to handleDonethatUrl as before.
 */
function openDonethatUrl(urlString) {
  const workTool = parseWorkToolGrantUrl(urlString);
  if (!workTool) {
    handleDonethatUrl(urlString);
    return;
  }
  log.info('[worksync] Work tool sign-in handed over', { provider: workTool.provider });
  pendingWorkToolGrant = workTool;
  tryDeliverWorkToolGrant();
}

function tryDeliverWorkToolGrant() {
  if (!pendingWorkToolGrant) return;
  if (!mainWindow || mainWindow.isDestroyed() || !rendererReadyForAuth) return;
  const payload = pendingWorkToolGrant;
  pendingWorkToolGrant = null;
  try {
    mainWindow.webContents.send('auth:worktool-grant', payload);
    if (!mainWindow.isVisible()) presentMainWindow();
    else restoreShowAndFocusMainWindow();
  } catch (e) {
    log.warn('Failed to send auth:worktool-grant to renderer:', e);
  }
}

function enqueueDeepLinkToken(token) {
  if (!token) return;
  pendingDeepLinkToken = token;
  tryDeliverDeepLinkToken();
}

function tryDeliverDeepLinkToken() {
  try {
    if (!pendingDeepLinkToken) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      log.info('[auth] Sign-in token queued: no main window');
      return;
    }
    if (!rendererReadyForAuth) {
      log.info('[auth] Sign-in token queued: renderer not ready');
      return;
    }

    const token = pendingDeepLinkToken;
    pendingDeepLinkToken = null;
    // Briefly suppress webview reloads to avoid interrupting auth UI
    try { suppressWebviewReloadUntil = Date.now() + 30000; } catch (_) {}
    try {
      mainWindow.webContents.send('firebase-custom-token', token);
      log.info('[auth] Sign-in token delivered to renderer');
    } catch (e) { log.warn('Failed to send firebase-custom-token to renderer:', e); }
  } catch (e) {
    log.error('Error in tryDeliverDeepLinkToken:', e);
  }
}

// Start localhost server for OAuth callback
async function startAuthServer() {
  if (authServer && authServer.isRunning()) {
    return authServer.getPort();
  }

  authServer = new AuthServer();
  const port = await authServer.start((token, googleTokens) => {
    const callbackState = consumeAuthCallback(googleTokens?.desktopState);
    if (!callbackState) {
      log.warn('Rejected localhost auth callback with invalid or expired desktop state');
      return false;
    }
    if (!isExpectedAuthCallback(callbackState, token, googleTokens)) {
      log.warn('Rejected localhost auth callback with unexpected flow result', {
        flow: callbackState.flow,
        requestCalendar: callbackState.requestCalendar,
        hasToken: !!token,
        hasGoogleTokens: !!googleTokens?.idToken,
        action: googleTokens?.action || null
      });
      return false;
    }

    handleAuthServerToken(token, {
      ...googleTokens,
      desktopFlow: callbackState.flow,
      requestCalendar: callbackState.requestCalendar
    }, mainWindow, enqueueDeepLinkToken);
    setImmediate(stopAuthServer);
    return true;
  });
  return port;
}

// Stop the auth server
function stopAuthServer() {
  if (authServer) {
    authServer.stop();
    authServer = null;
  }
  pendingAuthCallbacks.clear();
  shellGoogleSignIn = null;
}

function extractGoogleSignInUrl(data) {
  return data && (data.authUrl || data.url || (data.data && data.data.url));
}

async function fetchGoogleSignInUrl({ desktopState, requestCalendar = false, idToken = null }) {
  const startedAt = Date.now();
  const port = await startAuthServer();
  const serverReadyAt = Date.now();
  const redirectUrl = buildAuthRedirectUrl(port, desktopState);
  const data = await getGoogleSignInUrl({ port, redirectUrl, requestCalendar, idToken });
  log.info('[auth] Google sign-in URL fetched', {
    authServerMs: serverReadyAt - startedAt,
    signInStartMs: Date.now() - serverReadyAt
  });
  return extractGoogleSignInUrl(data);
}

function isShellGoogleSignInReusable() {
  return !!shellGoogleSignIn
    && pendingAuthCallbacks.has(shellGoogleSignIn.desktopState)
    && Date.now() - shellGoogleSignIn.createdAt < SHELL_GOOGLE_SIGNIN_REUSE_MS;
}

// Returns the in-flight or cached shell sign-in URL, fetching a fresh one when
// none is reusable. Stale entries are left to expire so a browser tab opened
// from them can still complete.
function prepareShellGoogleSignIn() {
  if (isShellGoogleSignInReusable()) {
    return { promise: shellGoogleSignIn.promise, reused: true };
  }
  const desktopState = createAuthCallback('signin');
  const request = { desktopState, createdAt: Date.now(), promise: null };
  request.promise = fetchGoogleSignInUrl({ desktopState }).catch((error) => {
    if (shellGoogleSignIn === request) shellGoogleSignIn = null;
    throw error;
  });
  shellGoogleSignIn = request;
  return { promise: request.promise, reused: false };
}

// Track last time we reloaded the embedded webview to avoid excessive reloads
const RELOAD_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
let lastWebviewReloadAt = 0;
let mainLogMirrorInstalled = false
let webContentsLogMirrorInstalled = false
let processMetricsInterval = null
// The embedded portal is now kept loaded while the window is hidden, so its
// process is watched: if it stays above the memory budget across consecutive
// samples the renderer is told to unload it, and the next open reloads it.
const PORTAL_MEMORY_BUDGET_MB = Number(process.env.DT_PORTAL_MEMORY_BUDGET_MB || 900)
const PORTAL_MEMORY_BREACHES_BEFORE_UNLOAD = 3
let portalMemoryBreaches = 0
let lastRecordingAdjustAt = 0
let lastWebviewActivityAt = 0

if (DEBUG) {
  // For debugging, replace console with more verbose electron-log
  const originalConsole = { ...console };
  console.log = (...args) => { log.info(...args); originalConsole.log(...args); };
  console.error = (...args) => { log.error(...args); originalConsole.error(...args); };
  console.warn = (...args) => { log.warn(...args); originalConsole.warn(...args); };
  console.info = (...args) => { log.info(...args); originalConsole.info(...args); };
  console.debug = (...args) => { log.debug(...args); originalConsole.debug(...args); };
}

// Only replace console in production, not in debug mode
if (app.isPackaged && !DEBUG) {
  console.log = log.info.bind(log)
  console.error = log.error.bind(log)
  console.warn = log.warn.bind(log)
  console.info = log.info.bind(log)
  console.debug = log.debug.bind(log)
}

// Configure logging based on environment
if (app.isPackaged) {
  // In production: only show warnings and errors (to console when safe)
  const isLinux = process.platform === 'linux'
  let hasAttachedConsole = false
  try {
    const tty = require('tty')
    hasAttachedConsole = tty.isatty(1) || tty.isatty(2)
  } catch (_) {}

  if (isLinux && !hasAttachedConsole) {
    // No TTY → disable console transport to avoid EPIPE
    log.transports.console.level = false
    // Also redirect any raw stdout/stderr writes to the file transport
    try {
      const fs = require('fs')
      const logFilePath = log.transports.file.getFile().path
      const stream = fs.createWriteStream(logFilePath, { flags: 'a' })
      const safeWrite = (chunk, encoding, callback) => {
        try { stream.write(Buffer.isBuffer(chunk) ? chunk : String(chunk)) } catch (_) {}
        return true
      }
      // Replace low-level writers to avoid EPIPE from any dependency
      try { process.stdout.write = safeWrite } catch (_) {}
      try { process.stderr.write = safeWrite } catch (_) {}
    } catch (_) {}
  } else {
    log.transports.console.level = 'warn'
  }
  log.transports.file.level = 'info'  // Still log info to file for troubleshooting
} else {
  // In development: show all logs
  log.transports.console.level = 'silly'
  log.transports.file.level = 'silly'
}

function formatLogArgs(args) {
  return args
    .map((arg) => {
      if (typeof arg === 'string') return arg
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`
      try {
        return JSON.stringify(arg)
      } catch (_) {
        return String(arg)
      }
    })
    .join(' ')
}

function mapRendererConsoleLevel(level) {
  if (typeof level === 'string') {
    const normalized = level.toLowerCase()
    if (normalized === 'error') return 'error'
    if (normalized === 'warn' || normalized === 'warning') return 'warn'
    if (normalized === 'debug' || normalized === 'verbose') return 'debug'
    return 'info'
  }
  if (level === 2) return 'error'
  if (level === 1) return 'warn'
  if (level === 3) return 'debug'
  return 'info'
}

function trimUrl(url) {
  if (!url || typeof url !== 'string') return ''
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch (_) {
    return url.split('?')[0].slice(0, 180)
  }
}

function setupMainLogMirror() {
  if (mainLogMirrorInstalled) return
  mainLogMirrorInstalled = true
  const levels = ['error', 'warn', 'info', 'debug', 'verbose', 'silly']
  for (const level of levels) {
    if (typeof log[level] !== 'function') continue
    const original = log[level].bind(log)
    log[level] = (...args) => {
      try {
        recordLog(level, 'main', formatLogArgs(args))
      } catch (_) {}
      return original(...args)
    }
  }
}

function setupWebContentsLogMirror() {
  if (webContentsLogMirrorInstalled) return
  webContentsLogMirrorInstalled = true
  app.on('web-contents-created', (_event, contents) => {
    try {
      contents.on('console-message', (event) => {
        try {
          const level = event?.level
          const message = typeof event?.message === 'string' ? event.message : String(event?.message || '')
          const lineNumber = event?.lineNumber
          const sourceId = event?.sourceId
          const type = typeof contents.getType === 'function' ? contents.getType() : 'unknown'
          const source = `renderer:${type}:${contents.id}`
          const meta = {}
          if (lineNumber) meta.line = String(lineNumber)
          if (sourceId) meta.sourceId = String(sourceId).split('?')[0].slice(0, 180)
          if (typeof contents.getURL === 'function') {
            const currentUrl = trimUrl(contents.getURL())
            if (currentUrl) meta.url = currentUrl
          }
          recordLog(mapRendererConsoleLevel(level), source, message, meta)
        } catch (_) {}
      })
    } catch (_) {}
  })
}

setupMainLogMirror()
setupWebContentsLogMirror()

// Global hook: surface ERROR logs as non-sticky in-app notifications
// Only enable this behavior in DEBUG mode to avoid disruptive overlays in production
try {
  log.hooks.push((message) => {
    if (!message || message.level !== 'error') return message;
    if (!DEBUG) return message;
    if (!app.isReady() || !mainWindow) return message;
    try {
      const data = Array.isArray(message.data) ? message.data : [message.data];
      const text = data.filter(Boolean).map(String).join(' ');
      const body = text.substring(0, 160) + (text.length > 160 ? '…' : '');
      try { if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) hideOverlayWindow(); } catch (e) {}
      mainWindow.webContents.send('request-notification', {
        id: 'log-error-' + Date.now(),
        title: 'DoneThat Error',
        message: body,
        sticky: false
      });
    } catch (_) {}
    return message;
  });
} catch (_) {}

function restoreShowAndFocusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (typeof mainWindow.isMinimized === 'function' && mainWindow.isMinimized()) {
      mainWindow.restore();
    }
  } catch (e) {}
  try { mainWindow.show(); } catch (e) {}
  try { mainWindow.focus(); } catch (e) {}
}

function persistOverlayPosition(x, y, height) {
  try {
    const roundedX = Math.round(x)
    const roundedY = Math.round(y)
    const resolvedHeight = Number.isFinite(height)
      ? Math.round(height)
      : Math.round(overlayWindow?.getBounds?.().height || OVERLAY_COLLAPSED_HEIGHT)
    const bottom = roundedY + resolvedHeight
    const display = screen.getDisplayNearestPoint({ x: roundedX, y: roundedY })
    const displayId = display?.id

    overlayResizeAnchorBottom = bottom
    savedOverlayPosition = { x: roundedX, y: roundedY, bottom, displayId }
    overlayPositionUserSet = true

    if (!overlayStore) return
    clearTimeout(saveOverlayPositionDebounce)
    saveOverlayPositionDebounce = setTimeout(() => {
      try { overlayStore.set('overlayPosition', savedOverlayPosition) } catch (e) {}
    }, 200)
  } catch (e) {}
}

// Stops the on-device model worker and any model download (the partial file
// stays for resume). Not awaited: quitting must not wait on it.
function shutdownLocalModelForQuit() {
  localModel.shutdown().catch((error) => {
    log.warn('[localModel] Shutdown failed:', error?.message || error)
  })
}

function forwardLocalModelStatus() {
  localModel.cleanupOrphanedModelFiles().catch((error) => {
    log.warn('[localModel] Removing old model files failed:', error?.message || error)
  })
  if (!localModel.isBundledSupported()) return
  localModel.onStatusChange((status) => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    mainWindow.webContents.send('localModel:status', status)
  })
}

function installUpdate(payload) {
  if (isAutoUpdateDisabled({ store: earlyConfigStore })) {
    log.info('Skipping update install: auto-update disabled')
    return
  }
  shutdownLocalModelForQuit();
  const runAfter = payload && payload.forceRunAfter === true;
  if (process.platform === 'win32') {
    autoUpdater.quitAndInstall(true, runAfter);
  } else {
    app.isQuitting = true;
    autoUpdater.quitAndInstall();
  }
}

function applyAutoUpdateDisabledToUpdater() {
  const disabled = isAutoUpdateDisabled({ store: earlyConfigStore })
  if (disabled) {
    try { autoUpdater.autoDownload = false } catch (_) {}
    try { autoUpdater.autoInstallOnAppQuit = false } catch (_) {}
  } else {
    try { autoUpdater.autoDownload = true } catch (_) {}
    try { autoUpdater.autoInstallOnAppQuit = app.isPackaged } catch (_) {}
  }
  return disabled
}

// electron-updater's AppImageUpdater.doInstall() unlinks the running AppImage and
// moves the new file into its parent directory. When the AppImage lives in a
// root-owned location (e.g. /opt, /usr/local/bin) this fails with EACCES unless
// the app was launched with sudo. The error is only logged, so the user sees
// nothing happen. Probe writability up front so we can surface a useful message
// instead of silently failing.
function isAppImageWritable() {
  if (process.platform !== 'linux') return { writable: true, path: null };
  const appImagePath = process.env.APPIMAGE;
  if (!appImagePath) {
    return { writable: false, reason: 'APPIMAGE env not set', path: null };
  }
  try {
    const fs = require('fs');
    fs.accessSync(appImagePath, fs.constants.W_OK);
    fs.accessSync(path.dirname(appImagePath), fs.constants.W_OK);
    return { writable: true, path: appImagePath };
  } catch (e) {
    return { writable: false, reason: e.code || e.message, path: appImagePath };
  }
}

function openDownloadPage() {
  try {
    const { shell } = require('electron');
    shell.openExternal('https://donethat.ai/download');
  } catch (e) {
    log.error('Failed to open download page:', e);
  }
}

function isUpdaterCachePermissionError(error) {
  const text = [
    error?.code,
    error?.message,
    error?.stack
  ].filter(Boolean).join(' ')

  return /(?:EPERM|EACCES)/.test(text) && /donethat-updater|updater|pending/.test(text)
}

async function checkWindowsUpdaterCacheWritable() {
  if (process.platform !== 'win32') return { writable: true, path: null }

  try {
    const fs = require('fs')
    if (typeof autoUpdater.getOrCreateDownloadHelper !== 'function') {
      return { writable: true, path: null }
    }
    const helper = await autoUpdater.getOrCreateDownloadHelper()
    const cacheDir = helper?.cacheDirForPendingUpdate
    if (!cacheDir) return { writable: true, path: null }

    await fs.promises.mkdir(cacheDir, { recursive: true })
    await fs.promises.access(cacheDir, fs.constants.W_OK)
    return { writable: true, path: cacheDir }
  } catch (error) {
    return {
      writable: false,
      path: error?.path || null,
      reason: error?.code || error?.message || 'unknown'
    }
  }
}

function notifyManualWindowsUpdate(info, writeCheck) {
  updateAvailable = true
  const version = info?.version ? ` (${info.version})` : ''
  const locationHint = writeCheck?.path
    ? `DoneThat can't write to its updater cache at ${writeCheck.path}.`
    : `DoneThat can't write to its updater cache.`

  try {
    if (mainWindow) {
      mainWindow.webContents.send('update:available')
      mainWindow.webContents.send('request-notification', {
        id: 'update-manual-download-windows',
        title: 'DoneThat Update Available',
        message: `A new version${version} is available. ${locationHint} Download and install the latest version manually.`,
        sticky: true,
        action: { label: 'Download', channel: 'update:open-download-page', payload: null }
      })
    }
  } catch (e) {
    log.warn('Failed to send manual-update notify (windows):', e)
  }
}

function notifyManualLinuxUpdate(info) {
  updateAvailable = true
  const version = info?.version ? ` (${info.version})` : ''

  try {
    if (mainWindow) {
      mainWindow.webContents.send('update:available')
      mainWindow.webContents.send('request-notification', {
        id: 'update-manual-download-linux',
        title: 'DoneThat Update Available',
        message: `A new version${version} is available. Automatic updates aren't available for this install (it isn't running as an AppImage). Download and install the latest version manually.`,
        sticky: true,
        action: { label: 'Download', channel: 'update:open-download-page', payload: null }
      })
    }
  } catch (e) {
    log.warn('Failed to send manual-update notify (linux):', e)
  }
}

// Restarting is the recovery the sign-in watchdog offers when sign-in stalls.
function relaunchApp(reason) {
  log.info('[app] Relaunching', { reason });
  app.isQuitting = true;
  app.relaunch();
  app.quit();
}

const AUTH_STEP_FIELDS = new Set(['source', 'method', 'stage', 'online', 'signedIn', 'code', 'ms']);

// Renderer sign-in steps, logged here so they land in main.log. Only known,
// non-identifying fields are kept.
function logAuthStep(payload) {
  const step = typeof payload?.step === 'string' ? payload.step.slice(0, 40) : 'unknown';
  const fields = {};
  for (const [key, value] of Object.entries(payload?.fields || {})) {
    if (!AUTH_STEP_FIELDS.has(key)) continue;
    if (typeof value === 'boolean' || typeof value === 'number') fields[key] = value;
    if (typeof value === 'string') fields[key] = value.slice(0, 80);
  }
  log.info(`[auth] ${step}`, fields);
}

function dispatchNotificationAction(action) {
  const channel = action && action.channel;
  const payload = action && action.payload;
  if (!channel) return;

  if (channel === 'app:relaunch') {
    relaunchApp('notification');
    return;
  }

  if (channel === 'resumeRecording') {
    if (stateManager?.isManualPauseAllowed && !stateManager.isManualPauseAllowed()) {
      return;
    }
    startRecording();
    return;
  }

  if (channel === 'update:install') {
    installUpdate(payload);
    return;
  }

  if (channel === 'update:open-download-page') {
    openDownloadPage();
    return;
  }

  if (channel === 'overlay:open-main' && typeof payload === 'string') {
    navigateToView(payload);
    return;
  }

  log.warn('Unknown desktop notification action channel:', channel);
}

function makeDesktopNotificationKey(payload) {
  const title = String(payload?.title || 'DoneThat').trim()
  const message = String(payload?.message || '').trim()
  const actionChannel = String(payload?.action?.channel || '').trim()
  const actionLabel = String(payload?.action?.label || '').trim()
  return `${title}\n${message}\n${actionChannel}\n${actionLabel}`
}

function shouldSuppressDesktopNotification(payload) {
  const now = Date.now()
  const key = makeDesktopNotificationKey(payload)
  const lastShownAt = desktopNotificationHistory.get(key)

  if (typeof lastShownAt === 'number' && (now - lastShownAt) < DESKTOP_NOTIFICATION_DEBOUNCE_MS) {
    return true
  }

  desktopNotificationHistory.set(key, now)

  // Keep map bounded and fresh; remove entries older than debounce window.
  for (const [historyKey, timestamp] of desktopNotificationHistory) {
    if ((now - timestamp) >= DESKTOP_NOTIFICATION_DEBOUNCE_MS) {
      desktopNotificationHistory.delete(historyKey)
    }
  }

  return false
}

////// AUTOUPDATER /////

// Configure autoUpdater
function setupAutoUpdater() {
  // Use the centralized logger, minus the two routine lines every hourly check
  // writes ("Checking for update" / "... is not available"), which buried
  // everything else in the log file.
  const ROUTINE_UPDATER_INFO = /^(Checking for update|Update for version .* is not available)/
  autoUpdater.logger = {
    info: (msg, ...rest) => {
      if (typeof msg === 'string' && ROUTINE_UPDATER_INFO.test(msg)) return
      log.info(msg, ...rest)
    },
    warn: (...args) => log.warn(...args),
    error: (...args) => log.error(...args),
    debug: (...args) => log.debug(...args)
  }
  // Add configuration for GitHub provider
  autoUpdater.allowDowngrade = false // No difference here becauase for me channel=arch
  autoUpdater.allowPrerelease = false // Terrible naming, actually means "don't update to latest/stable releases"
  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = app.isPackaged; // Only install on quit in packaged app
  autoUpdater.forceDevUpdateConfig = true; // Force check in dev mode
  if (applyAutoUpdateDisabledToUpdater()) {
    log.info('Auto-update disabled (hidden test pause or DONETHAT_DISABLE_AUTO_UPDATE)')
  }

  // Set the correct channel based on the current architecture
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  autoUpdater.channel = arch

  autoUpdater.on('update-available', (info) => {
    // Only relevant when autoDownload was disabled up front; otherwise the
    // update-downloaded handler takes over.
    if (autoUpdater.autoDownload !== false) return

    if (process.platform === 'linux' && linuxAppImageUnavailable) {
      log.warn('Update available but APPIMAGE env not set; offering manual download instead.')
      notifyManualLinuxUpdate(info)
      return
    }

    if (process.platform !== 'win32') return
    const writeCheck = windowsUpdaterCacheWriteCheck
    if (!writeCheck || writeCheck.writable) return
    log.warn(`Windows updater cache is not writable (${writeCheck.reason}); offering manual download instead.`)
    notifyManualWindowsUpdate(info, writeCheck)
  })

  autoUpdater.on('update-downloaded', (info) => {
    if (isAutoUpdateDisabled({ store: earlyConfigStore })) {
      log.info('Update downloaded but auto-update is disabled; skipping install:', info.version)
      return
    }
    log.info('Update downloaded:', info.version)
    updateAvailable = true

    if (app.isPackaged) {
      // Different update strategies per platform
      if (process.platform === 'win32') {
        // Windows - install silently after download
        log.info('Windows platform: using silent update');
        setTimeout(() => {
          log.info('Executing quitAndInstall() for Windows');
          installUpdate({ forceRunAfter: true });
        }, 1000); // 1 second delay
      } else if (process.platform === 'linux') {
        // Linux - show dialog, never silent install
        log.info('Linux platform: using dialog-based update');

        const writeCheck = isAppImageWritable();
        if (!writeCheck.writable) {
          log.warn(`AppImage at ${writeCheck.path || '<unknown>'} is not writable (${writeCheck.reason}); in-place update would fail. Offering manual download instead.`);
          // Prevent electron-updater from retrying the same doomed install on app quit.
          try { autoUpdater.autoInstallOnAppQuit = false; } catch (_) {}

          const locationHint = writeCheck.path
            ? `The current AppImage at ${writeCheck.path} can't be replaced without elevated permissions.`
            : `The current AppImage location can't be replaced without elevated permissions.`;
          try {
            if (mainWindow) {
              mainWindow.webContents.send('update:available');
              mainWindow.webContents.send('request-notification', {
                id: 'update-manual-download',
                title: 'DoneThat Update Available',
                message: `A new version (${info.version}) is ready. ${locationHint} Download the latest AppImage and replace the existing one, or move the AppImage to a user-writable folder (e.g. ~/Applications) to enable auto-updates.`,
                sticky: true,
                action: { label: 'Download', channel: 'update:open-download-page', payload: null }
              });
            }
          } catch (e) { log.warn('Failed to send manual-update notify (linux):', e); }
          return;
        }

        try {
          if (mainWindow) {
            mainWindow.webContents.send('update:available');
            mainWindow.webContents.send('request-notification', {
              id: 'update-available',
              title: 'DoneThat Update Available',
              message: `A new version (${info.version}) is available and has been downloaded.`,
              sticky: true,
              action: { label: 'Install Update', channel: 'update:install', payload: { forceRunAfter: false } }
            });
          }
        } catch (e) { log.warn('Failed to send in-app update notify (linux):', e); }
      } else {
        // macOS - use the original silent install approach
        log.info('macOS platform: using silent update');
        setTimeout(() => {
          log.info('Executing quitAndInstall() for macOS');
          app.isQuitting = true; // Explicitly set this flag to prevent event.preventDefault in close handlers
          shutdownLocalModelForQuit();
          autoUpdater.quitAndInstall();
        }, 1000); // 1 second delay
      }
    } else {
      log.info('Development mode: skipping update installation');
    }
  })

  autoUpdater.on('error', (error) => {
    if (process.platform === 'win32' && isUpdaterCachePermissionError(error)) {
      log.warn('Windows updater cache permission error; auto-update will be skipped:', error?.message || error)
      try { autoUpdater.autoDownload = false } catch (_) {}
      // The up-front writability probe (fs.access W_OK) is unreliable on Windows ACLs,
      // so the cache can read as writable yet fail the actual download here. In that
      // case update-available already returned early without notifying, so surface the
      // manual-download prompt now. (Deduped 8h by message, so retries don't spam.)
      const writeCheck = (windowsUpdaterCacheWriteCheck && !windowsUpdaterCacheWriteCheck.writable)
        ? windowsUpdaterCacheWriteCheck
        : { writable: false, path: error?.path || null, reason: error?.code || 'EPERM' }
      notifyManualWindowsUpdate(null, writeCheck)
      return
    }

    log.error('Update error:', error);

    // More detailed error logging
    if (error.stack) {
      log.error('Error stack:', error.stack);
    }
    if (error.code) {
      log.error('Error code:', error.code);
    }
  })
}

async function checkForUpdatesSafely(label) {
  if (isAutoUpdateDisabled({ store: earlyConfigStore })) {
    applyAutoUpdateDisabledToUpdater()
    log.info(`Skipping ${label} update check: auto-update disabled`)
    return
  }

  try { autoUpdater.autoDownload = true } catch (_) {}

  if (process.platform === 'win32') {
    const writeCheck = await checkWindowsUpdaterCacheWritable()
    windowsUpdaterCacheWriteCheck = writeCheck
    autoUpdater.autoDownload = writeCheck.writable

    if (!writeCheck.writable) {
      log.warn(`Windows updater cache at ${writeCheck.path || '<unknown>'} is not writable (${writeCheck.reason}); checking metadata only.`)
    }
  } else if (process.platform === 'linux') {
    // AppImageUpdater needs process.env.APPIMAGE to point at the running image.
    // When it's unset the download throws "APPIMAGE env is not defined", so only
    // auto-download when we have a real AppImage path; otherwise check metadata
    // only and surface a manual-download prompt from the update-available handler.
    linuxAppImageUnavailable = !process.env.APPIMAGE
    autoUpdater.autoDownload = !linuxAppImageUnavailable

    if (linuxAppImageUnavailable) {
      log.warn('APPIMAGE env not set; in-place AppImage update is unavailable. Checking metadata only.')
    }
  }

  try {
    await autoUpdater.checkForUpdates()
  } catch (err) {
    if (process.platform === 'win32' && isUpdaterCachePermissionError(err)) {
      log.warn(`Windows updater cache permission error during ${label} update check:`, err?.message || err)
      try { autoUpdater.autoDownload = false } catch (_) {}
      return
    }
    log.error(`Error in ${label} update check:`, err)
  }
}

// Function to handle scheduled update checks
function scheduleUpdateChecks() {

  // First check after 1 minute to let the app fully initialize
  setTimeout(() => {    
    checkForUpdatesSafely('first')

    // Then check every hour
    setInterval(() => {
      checkForUpdatesSafely('hourly')
    }, 60 * 60 * 1000);
  }, 1 * 60 * 1000);
}

/**
 * OS process id of the embedded portal webview, or null when it is unloaded.
 *
 * The portal is a separate <webview> guest, so it never shows up as the main
 * window's own webContents.
 */
function getPortalProcessId() {
  try {
    const guest = webContents.getAllWebContents().find((wc) => {
      try {
        return !wc.isDestroyed() && wc.getType() === 'webview'
      } catch (_) {
        return false
      }
    })
    if (!guest) return null
    const pid = guest.getOSProcessId()
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch (_) {
    return null
  }
}

/**
 * Unload the kept-warm portal if its process stays over the memory budget.
 *
 * Keeping the webview loaded across window hides is what makes reopening
 * instant, but it is only acceptable with a hard ceiling: a run of samples
 * above the budget hands the memory back, and the next open reloads the page.
 */
function enforcePortalMemoryBudget(portal) {
  if (!portal) {
    portalMemoryBreaches = 0
    return
  }

  if (portal.privateMb <= PORTAL_MEMORY_BUDGET_MB) {
    portalMemoryBreaches = 0
    return
  }

  portalMemoryBreaches += 1
  if (portalMemoryBreaches < PORTAL_MEMORY_BREACHES_BEFORE_UNLOAD) return
  portalMemoryBreaches = 0

  // Never pull the page out from under someone who is looking at it.
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) return

  try {
    mainWindow?.webContents?.send('webview:unload', { reason: 'memory-budget' })
    recordSignal('portal_unloaded_for_memory', {
      privateMb: portal.privateMb,
      budgetMb: PORTAL_MEMORY_BUDGET_MB
    })
  } catch (_) {}
}

function startProcessMetricsSampling() {
  if (processMetricsInterval) {
    clearInterval(processMetricsInterval)
    processMetricsInterval = null
  }

  const sample = () => {
    try {
      const metrics = app.getAppMetrics()
      if (!Array.isArray(metrics) || metrics.length === 0) return

      const normalized = metrics.map((item) => {
        const cpuPercent = Number(item?.cpu?.percentCPUUsage || 0)
        // Both fields are kilobytes, not bytes - getAppMetrics reports memory in KB.
        // privateBytes is 0 on Windows, so fall back to the working set there;
        // reporting only privateBytes made every Windows sample look free.
        const memoryKb = Number(item?.memory?.privateBytes || 0) ||
          Number(item?.memory?.workingSetSize || 0)
        return {
          pid: item?.pid,
          type: item?.type || 'unknown',
          cpuPercent: Number.isFinite(cpuPercent) ? Math.round(cpuPercent * 100) / 100 : 0,
          privateMb: Number.isFinite(memoryKb) ? Math.round((memoryKb / 1024) * 100) / 100 : 0
        }
      })

      const byCpu = [...normalized].sort((a, b) => b.cpuPercent - a.cpuPercent)
      const hot = byCpu[0]
      const second = byCpu[1]
      const totalPrivateMb = Math.round(normalized.reduce((sum, item) => sum + item.privateMb, 0) * 100) / 100
      const totalCpuPercent = Math.round(normalized.reduce((sum, item) => sum + item.cpuPercent, 0) * 100) / 100

      const portalPid = getPortalProcessId()
      const portal = portalPid ? normalized.find((item) => item.pid === portalPid) : null

      recordSignal('process_metrics_sample', {
        sampleCount: metrics.length,
        hotType: hot?.type || 'unknown',
        hotPid: hot?.pid,
        hotCpuPercent: hot?.cpuPercent ?? 0,
        hotPrivateMb: hot?.privateMb ?? 0,
        secondType: second?.type || 'none',
        secondCpuPercent: second?.cpuPercent ?? 0,
        totalPrivateMb,
        totalCpuPercent,
        portalLoaded: !!portal,
        portalPrivateMb: portal?.privateMb ?? 0,
        portalCpuPercent: portal?.cpuPercent ?? 0,
        windowVisible: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())
      })

      enforcePortalMemoryBudget(portal)
    } catch (_) {}
  }

  sample()
  processMetricsInterval = setInterval(sample, 30_000)
}

async function emitLaunchConfigSnapshot() {
  try {
    const inputSettings = getInputDataSettings()
    const localState = await stateManager?.getLocalProcessingState?.()
    const hasOpenAI = !!localState?.state?.openAICompatible?.hasApiKey
    const hasGemini = !!localState?.state?.gemini?.hasKey
    const hasBundled = !!localState?.state?.bundled?.enabled
    let localProvider = 'none'
    if (hasBundled) localProvider = 'bundled'
    else if (hasOpenAI) localProvider = 'openai'
    else if (hasGemini) localProvider = 'gemini'
    recordSignal('launch_config_snapshot', {
      audioEnabled: !!inputSettings?.audio,
      systemAudioEnabled: !!inputSettings?.systemAudio,
      localProvider,
      overlayCreated: !!(overlayWindow && !overlayWindow.isDestroyed()),
      mainVisible: !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible())
    })
  } catch (_) {}
}

// Add IPC handler for getting app version
ipcMain.handle('get-app-version', () => {
  return app.getVersion();
});

// Expose debug flag to renderer
ipcMain.handle('get-debug-flag', () => {
  return DEBUG === true;
});

ipcMain.handle('get-main-window-visibility', () => {
  try {
    return !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  } catch (_) {
    return false;
  }
});

// Recording control handlers for renderer topbar
// The portal's light/dark choice (relayed by src/index.js from the webview).
ipcMain.on('theme:set', (_event, preference) => {
  themeController.set(preference)
})

// Keep the window's own background with the theme, for the frames before
// content paints (resize, reload).
nativeTheme.on('updated', () => {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(themeController.windowBackground())
    }
  } catch (error) {}
})

ipcMain.on('pauseForMs', (event, ms) => {
  if (stateManager?.isManualPauseAllowed && !stateManager.isManualPauseAllowed()) {
    return;
  }
  try { stateManager?.pauseRecording(Number(ms), mainWindow); } catch (e) {}
});
ipcMain.on('pauseForToday', () => {
  if (stateManager?.isManualPauseAllowed && !stateManager.isManualPauseAllowed()) {
    return;
  }
  try { stateManager?.pauseForToday(mainWindow); } catch (e) {}
});
ipcMain.on('logout-request', () => {
  if (mainWindow) {
    mainWindow.webContents.send('logout');
  }
});

// Ensure UI reacts on logout: hide overlay, show main window, and notify.
// Also drops what the signed-out account left behind, so the next account on
// this computer starts clean. Safe to receive more than once.
ipcMain.on('logout', () => {
  try {
    if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
      hideOverlayWindow();
    }
  } catch (e) {}
  cancelOnboardingImmediateCapture();
  try { clearAccountCaptureState(); } catch (error) {
    log.warn('[logout] Could not clear capture state:', error?.message || error);
  }
  clearPortalWebSession();
  if (mainWindow) {
    restoreShowAndFocusMainWindow();
  }
});

// The embedded web app's own session (cookies, storage, IndexedDB) must not
// outlive sign-out. Storage is cleared for the web app's origin only: the host
// window shares this partition and keeps its own local preferences (it sets no
// cookies, so all of the partition's cookies go).
function clearPortalWebSession() {
  try {
    const portalSession = session.fromPartition('persist:donethat');
    Promise.all([
      portalSession.clearStorageData({ origin: TRUSTED_PORTAL_ORIGIN }),
      portalSession.clearStorageData({ storages: ['cookies'] })
    ]).catch((error) => log.warn('[logout] Could not clear the web app session:', error?.message || error));
  } catch (error) {
    log.warn('[logout] Could not clear the web app session:', error?.message || error);
  }
}

// Add IPC handler for custom token
ipcMain.on('firebase-custom-token', (event, token) => {
  if (mainWindow) {
    mainWindow.webContents.send('firebase-custom-token', token);
  }
});

// Add IPC handler for processing external URLs
ipcMain.on('process-external-url', (event, urlString) => {
  if (mainWindow) {
    mainWindow.webContents.send('process-external-url', urlString);
  }
});

// Add IPC handler to focus app window
ipcMain.on('focus-app-window', (event) => {
  try {
    if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
      hideOverlayWindow();
    }
  } catch (e) {}
  if (mainWindow) {
    restoreShowAndFocusMainWindow();
  }
});

ipcMain.handle('checkWindowsPermission', async () => {
  try {
    let hasPermission = await checkWindowsPermission('explicit-check');
    if (!hasPermission) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        hasPermission = await checkWindowsPermission('explicit-check-recheck');
        if (hasPermission) break;
      }
    }
    return hasPermission;
  } catch (error) {
    log.warn('Passive Windows permission check failed:', error);
    return false;
  }
});

ipcMain.handle('checkMicrophonePermission', async (_event, forceRefresh = false) => {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    const hasPermission = await checkMicrophonePermission(!!forceRefresh, {
      allowPrompt: false,
      mainWindow
    });
    return !!hasPermission;
  } catch (error) {
    log.warn('Passive microphone permission check failed:', error);
    return false;
  }
});

////// AUTOSTART /////

// Fix autostart implementation with platform-specific logic
function setupAutoStart() {
  try {
    if (process.platform === 'win32') {
      // For Windows, use the exact process path without going up a directory
      app.setLoginItemSettings({
        openAtLogin: true,
        path: process.execPath,
        args: []
      });

      log.info('Windows autostart configured with path:', process.execPath);
    } else if (process.platform === 'darwin') {
      // For macOS, use the special path resolution needed for app bundles
      const appFolder = path.dirname(process.execPath);
      const exeName = path.basename(process.execPath);
      const macOSPath = path.resolve(appFolder, '..', exeName);

      app.setLoginItemSettings({
        openAtLogin: true,
        path: macOSPath
      });

    } else if (process.platform === 'linux') {
      const storedValue = overlayStore?.get('linuxAutostartEnabled')
      const enabled = typeof storedValue === 'boolean' ? storedValue : true
      if (typeof storedValue !== 'boolean') {
        try { overlayStore?.set('linuxAutostartEnabled', true) } catch (_) {}
      }
      linuxAutostart.reconcile(enabled)
    }

    // After update is installed, this will run again with the new executable path
    // when the app restarts, ensuring the autostart always points to latest version
  } catch (error) {
    log.error('Failed to configure autostart:', error);
  }
}

////// MAIN /////

app.whenReady().then(async () => {
  recordStartupPhase('when_ready_entered')
  // Pull in anything the previous process could not send. Do this before the
  // first capture cycle so the backlog starts draining immediately, and early
  // enough that an unclean shutdown is visible in this session's first upload.
  try {
    const recovered = restorePersistedTelemetry()
    if (recovered.restored > 0) {
      log.info(`[telemetry] Recovered ${recovered.restored} record(s) from the previous session `
        + `(cleanShutdown=${recovered.cleanShutdown})`)
    }
  } catch (error) {
    log.warn('[telemetry] Backlog restore failed:', error?.message || error)
  }
  session.fromPartition('persist:donethat').setDisplayMediaRequestHandler(async (request, callback) => {
    let responded = false
    const respond = (payload) => {
      if (responded) return
      responded = true
      try {
        callback(payload)
      } catch (error) {
        log.warn('Failed to respond to display media request:', error)
      }
    }

    try {
      const sources = await getScreenSources(
        { types: ['screen'] },
        {
          wait: true,
          timeoutMs: 30000,
          caller: 'display_media'
        }
      )
      if (!sources) {
        log.warn('Timed out waiting for screen capture lock in display media request')
        respond({})
        return
      }

      if (!sources || sources.length === 0) {
        log.warn('No screen sources available for display media request')
        respond({})
        return
      }
      respond({
        video: sources[0],
        audio: 'loopback'
      })
    } catch (error) {
      log.error('Failed to resolve display media request handler source:', error)
      respond({})
    }
  })

  // Register Hotkey IPC early so renderer can invoke during startup
  ipcMain.handle('hotkey:get', async () => {
    try {
      const suffix = String(HOTKEY_SUFFIX || 'D').trim().slice(-1).toUpperCase();
      return { success: true, suffix, accelerator: getHotkeyAccelerator(), label: getHotkeyLabel(), registered: isHotkeyRegistered() };
    } catch (e) {
      return { success: false, error: String(e && e.message || e) };
    }
  });

  ipcMain.handle('hotkey:set', async (_event, payload) => {
    try {
      const raw = (payload && payload.suffix) || '';
      const clean = String(raw).trim();
      if (!clean || !/^[a-zA-Z]$/.test(clean.slice(-1))) {
        return { success: false, error: 'Suffix must be a single A-Z character.' };
      }
      HOTKEY_SUFFIX = clean.slice(-1).toUpperCase();
      try { overlayStore?.set('hotkeySuffix', HOTKEY_SUFFIX); } catch (_) {}
      // The Don hotkey wins if the user moves it onto the log time letter - but
      // the loser has to let go first. Registering while Log time still holds
      // the accelerator fails, and the subsequent unregister then leaves the
      // key bound to nothing at all.
      if (LOG_TIME_HOTKEY_SUFFIX && LOG_TIME_HOTKEY_SUFFIX === HOTKEY_SUFFIX) {
        LOG_TIME_HOTKEY_SUFFIX = '';
        try { overlayStore?.set('logTimeHotkeySuffix', ''); } catch (_) {}
        registerLogTimeGlobalShortcut();
        try {
          mainWindow?.webContents?.send('log-time-hotkey:updated', {
            success: true, suffix: '', accelerator: null, label: ''
          });
        } catch (_) {}
      }
      const registered = registerGlobalShortcut();
      registerLogTimeGlobalShortcut();
      // Refresh menus so accelerators/labels update
      refreshMenus();
      const payloadOut = { success: true, suffix: HOTKEY_SUFFIX, accelerator: getHotkeyAccelerator(), label: getHotkeyLabel(), registered: isHotkeyRegistered() };
      // The chat overlay names the hotkey in its notice row, so it must also
      // hear about a failed registration, which leaves no hotkey at all
      try { overlayWindow?.webContents?.send('hotkey:updated', payloadOut); } catch (_) {}
      if (!registered) {
        return { success: false, error: `Could not register ${getHotkeyLabel()}. It may be taken by another app.` };
      }
      try { mainWindow?.webContents?.send('hotkey:updated', payloadOut); } catch (_) {}
      return payloadOut;
    } catch (e) {
      return { success: false, error: String(e && e.message || e) };
    }
  });

  ipcMain.handle('log-time-hotkey:get', async () => {
    try {
      return {
        success: true,
        suffix: normalizeHotkeySuffix(LOG_TIME_HOTKEY_SUFFIX),
        accelerator: getLogTimeHotkeyAccelerator(),
        label: getLogTimeHotkeyLabel()
      };
    } catch (e) {
      return { success: false, error: String(e && e.message || e) };
    }
  });

  // An empty suffix clears the hotkey, which is also the default state.
  ipcMain.handle('log-time-hotkey:set', async (_event, payload) => {
    try {
      const raw = String((payload && payload.suffix) || '').trim();
      const suffix = raw ? normalizeHotkeySuffix(raw) : '';
      if (raw && !suffix) {
        return { success: false, error: 'Suffix must be a single A-Z character.' };
      }
      if (suffix && suffix === String(HOTKEY_SUFFIX || '').toUpperCase()) {
        return { success: false, error: 'That letter is already used by the Open Don hotkey.' };
      }
      LOG_TIME_HOTKEY_SUFFIX = suffix;
      try { overlayStore?.set('logTimeHotkeySuffix', LOG_TIME_HOTKEY_SUFFIX); } catch (_) {}
      if (!registerLogTimeGlobalShortcut()) {
        return { success: false, error: `Could not register ${getLogTimeHotkeyLabel()}. It may be taken by another app.` };
      }
      const payloadOut = {
        success: true,
        suffix: LOG_TIME_HOTKEY_SUFFIX,
        accelerator: getLogTimeHotkeyAccelerator(),
        label: getLogTimeHotkeyLabel()
      };
      try { mainWindow?.webContents?.send('log-time-hotkey:updated', payloadOut); } catch (_) {}
      return payloadOut;
    } catch (e) {
      return { success: false, error: String(e && e.message || e) };
    }
  });

  // Renderer readiness handshake for auth delivery (register BEFORE creating the window)
  ipcMain.on('renderer:ready-for-auth', () => {
    try {
      rendererReadyForAuth = true;
      tryDeliverDeepLinkToken();
      tryDeliverWorkToolGrant();
    } catch (e) {}
  });

  ipcMain.on('auth:step', (_event, payload) => {
    try { logAuthStep(payload); } catch (_) {}
  });

  ipcMain.on('app:relaunch', () => {
    relaunchApp('renderer');
  });

  ipcMain.on('telemetry:signal', (_event, payload = {}) => {
    try {
      const name = typeof payload?.name === 'string' ? payload.name : 'renderer_signal'
      const fields = payload && typeof payload.fields === 'object' ? payload.fields : {}
      recordSignal(name, fields)
    } catch (_) {}
  })

  // Register update IPC before loading the renderer; the top bar checks status during startup.
  ipcMain.on('update:install', (_event, payload) => {
    try {
      installUpdate(payload);
    } catch (e) { log.error('Failed to install update from banner:', e); }
  });

  ipcMain.on('update:open-download-page', () => {
    openDownloadPage();
  });

  ipcMain.handle('update:check-status', () => {
    return { available: updateAvailable };
  });

  ipcMain.handle('auto-update:get-disabled', () => {
    return getAutoUpdateDisableState({ store: earlyConfigStore });
  });

  ipcMain.handle('auto-update:toggle-disabled', () => {
    const state = toggleAutoUpdateDisabled({ store: earlyConfigStore });
    applyAutoUpdateDisabledToUpdater();
    log.info('Auto-update disable toggled', state);
    if (!state.disabled) {
      checkForUpdatesSafely('re-enable').catch(() => {});
    }
    return { ...state, message: describeAutoUpdateDisableState(state) };
  });

  ipcMain.handle('auth:google-signin', async (_event, payload) => {
    try {
      const requestCalendar = !!(payload && payload.requestCalendar);
      const fromPortal = !!(payload && payload.fromPortal);
      if (!requestCalendar && !fromPortal) {
        const requestedAt = Date.now();
        const { promise, reused } = prepareShellGoogleSignIn();
        const url = await promise;
        log.info('[auth] Google sign-in URL ready', { reused, waitMs: Date.now() - requestedAt });
        return url ? { success: true, url } : { success: false, error: 'No URL in response' };
      }
      const idToken = requestCalendar ? stateManager?.getIdToken?.() ?? null : null;
      if (requestCalendar && !idToken) {
        return { success: false, error: 'Missing authenticated session for calendar linking' };
      }
      const flow = fromPortal ? 'portal-signin' : 'signin';
      const desktopState = createAuthCallback(flow, requestCalendar);
      const url = await fetchGoogleSignInUrl({ desktopState, requestCalendar, idToken });
      if (url && fromPortal) markPortalSigninPending(requestCalendar);
      return url ? { success: true, url } : { success: false, error: 'No URL in response' };
    } catch (error) {
      log.error('Failed to get desktop Google Sign In URL from main:', error);
      return { success: false, error: error.message || String(error) };
    }
  });

  ipcMain.handle('auth:google-signin-prefetch', async () => {
    try {
      await prepareShellGoogleSignIn().promise;
      return { success: true };
    } catch (error) {
      log.warn('Failed to prefetch Google Sign In URL:', error?.message || error);
      return { success: false };
    }
  });

  ipcMain.handle('auth:google-signin-cancel', () => {
    log.info('[auth] Google sign-in cancelled');
    stopAuthServer();
    return { success: true };
  });

  ipcMain.handle('auth:google-reauth', async (_event, payload) => {
    try {
      const port = await startAuthServer();
      const desktopState = createAuthCallback('reauth', !!(payload && payload.requestCalendar));
      const redirectUrl = buildAuthRedirectUrl(port, desktopState);
      const data = await getGoogleReauthUrl({
        port,
        redirectUrl,
        idToken: payload && payload.idToken,
        requestCalendar: !!(payload && payload.requestCalendar),
      });
      const url = data && (data.authUrl || data.url || (data.data && data.data.url));
      if (url) markPortalReauthPending();
      return url ? { success: true, url } : { success: false, error: 'No URL in response' };
    } catch (error) {
      log.error('Failed to get desktop Google Reauth URL from main:', error);
      return { success: false, error: error.message || String(error) };
    }
  });

  // Create window as early as possible (kept hidden) to avoid losing early deep-links
  createWindow()
  forwardLocalModelStatus()

  // Lazy-load electron-store for overlay position persistence
  try {
    const { default: Store } = await import('electron-store');
    overlayStore = new Store({ name: 'donethat-config' });
    try {
      // Load persisted hotkey suffix if available
      const persistedSuffix = overlayStore.get('hotkeySuffix');
      if (typeof persistedSuffix === 'string' && persistedSuffix.length > 0) {
        HOTKEY_SUFFIX = String(persistedSuffix).trim().slice(-1).toUpperCase();
      }

      // Unset unless the user picked a letter.
      const persistedLogTimeSuffix = overlayStore.get('logTimeHotkeySuffix');
      if (typeof persistedLogTimeSuffix === 'string') {
        LOG_TIME_HOTKEY_SUFFIX = normalizeHotkeySuffix(persistedLogTimeSuffix);
      }

      savedOverlayPosition = overlayStore.get('overlayPosition') || null;
      if (savedOverlayPosition && Number.isFinite(savedOverlayPosition.x) && (Number.isFinite(savedOverlayPosition.y) || Number.isFinite(savedOverlayPosition.bottom))) {
        overlayPositionUserSet = true;
      } else {
        overlayPositionUserSet = false;
      }
    } catch (e) {}
  } catch (e) {}
  // Register custom URL scheme for Google SSO
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('donethat', process.execPath, [path.resolve(process.argv[1])])
    }
  } else {
    app.setAsDefaultProtocolClient('donethat')
  }

  // Initialize the state manager with necessary callbacks
  stateManager = await initState({
    checkRecording: checkAndAdjustRecording, // for pause state changes
    navigateToView: navigateToView, // for notifications
    mainWindow: mainWindow, // window reference
    overlayWindow: overlayWindow, // overlay window reference
    onOnboardingHoldChange: notifyOnboardingHoldState // top bar and Don follow the hold
  });



  // Create application menu
  refreshMenus();
  
  // Register for auth state change events from renderer
  ipcMain.on('auth-state-changed', (event, isAuthenticated) => {
    refreshMenus(); // Update menu on auth state change
  });

  // Background notification handlers
  ipcMain.on('background:notify', (_event, payload) => {
    try {
      if (shouldSuppressDesktopNotification(payload)) {
        log.info('Suppressed duplicate desktop notification within 8h window')
        return
      }

      const { title, message, action } = payload || {};
      const notification = new Notification({
        title: title || 'DoneThat',
        body: message || '',
        icon: notificationIconPath
      });

      const releaseDesktopNotification = () => {
        const i = activeDesktopNotifications.indexOf(notification)
        if (i >= 0) activeDesktopNotifications.splice(i, 1)
      }

      activeDesktopNotifications.push(notification)
      notification.on('close', releaseDesktopNotification)
      notification.on('failed', (event, error) => {
        log.warn('Desktop notification failed:', error?.message || error || 'unknown')
        releaseDesktopNotification()
      })

      notification.on('click', () => {
        try {
          try {
            if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
              hideOverlayWindow();
            }
          } catch (e) {}
          try {
            if (process.platform === 'darwin') {
              try { app.dock.show(); } catch (e) {}
              try { app.focus({ steal: true }); } catch (e) {}
            } else {
              try { app.focus(); } catch (e) {}
            }
          } catch (e) {}
          try {
            restoreShowAndFocusMainWindow();
          } catch (e) {
            log.error('Desktop notification focus failed:', e);
          }
          if (action && action.channel) {
            try {
              dispatchNotificationAction(action);
            } catch (e) {
              log.error('Desktop notification action failed:', e);
            }
          }
        } finally {
          releaseDesktopNotification()
        }
      });

      notification.show();
    } catch (e) {
      log.error('Error showing desktop notification:', e);
    }
  });

  // Native notifications are OS-managed and cannot be programmatically hidden.
  ipcMain.on('background:hide', () => {});

  // Check if main window is focused
  ipcMain.handle('check-main-window-focus', () => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        return { focused: mainWindow.isFocused(), visible: mainWindow.isVisible() };
      }
      return { focused: false, visible: false };
    } catch (e) {
      return { focused: false, visible: false };
    }
  });

  // Create tray with the default paused icon
  let trayIcon = nativeImage.createFromPath(trayIconPausedPath)

  if (process.platform === 'darwin') {
    trayIcon.setTemplateImage(true)
  }

  tray = new Tray(trayIcon)
  tray.setToolTip('DoneThat')

  // Call setupAutoStart here to ensure it runs after app is ready
  setupAutoStart();
  
  // Check screen capture permission (do not block window creation earlier)
  await checkScreenCapturePermission('startup')
  
  // Initial state check and schedule daily check
  checkAndAdjustRecording('startup');
  
  // Handle left-click to show a fresh context menu
  tray.on('click', () => {
    openTrayMenu()
  })

  // Also handle right-click to show a fresh context menu
  tray.on('right-click', () => {
    openTrayMenu()
  })

  
  // Create overlay window (hidden initially)
  createOverlayWindow()

  startProcessMetricsSampling();
  emitLaunchConfigSnapshot().catch(() => {})

  // Check for updates with proper error handling
  try {
    setupAutoUpdater();
    scheduleUpdateChecks();

  } catch (error) {
    log.error('Error setting up updater:', error);
  }

  // Register global shortcut for Open Chat (configurable suffix)
  try { registerGlobalShortcut(); } catch (e) { log.error('Error registering global shortcut:', e); }
  try { registerLogTimeGlobalShortcut(); } catch (e) { log.error('Error registering log time global shortcut:', e); }

  // Add daily auth check
  scheduleDailyAuthCheck();

  // Handle custom URL scheme for Google SSO and internal navigation
  app.on('open-url', (event, urlString) => {
    event.preventDefault();
    openDonethatUrl(urlString);
  });

  // Handle URL when app is launched with URL (all platforms)
  const argvUrl = process.argv.find(arg => arg.startsWith('donethat://'));
  if (argvUrl) openDonethatUrl(argvUrl);
})

////// OVERLAY IPC //////

ipcMain.handle('overlay:get-state', () => {
  return {
    isPaused: stateManager?.isPaused() ?? false,
    hasPermission: stateManager?.hasScreenCapturePermission() ?? false,
    isAuthenticated: stateManager?.isAuthenticated() ?? false
  }
})

  // Chat message handling - main window handles all Firebase logic
  ipcMain.handle('chat:send-message', async (event, messageData) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chat:process-message', messageData)
    } else {
      return { success: false, error: 'Main window not available' }
    }
    return { success: true, pending: true }
  })

  // Handle chat message response from main window
  ipcMain.on('chat:message-result', (event, result) => {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send('chat:message-update', result)
    }
  })

  // Handle chat messages from main window
  ipcMain.on('chat:set-messages', (event, messages) => {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send('chat:receive-messages', messages)
    }
  })

  // The main window holds proactive chats back while the overlay is composing
  ipcMain.on('chat:composing', (event, composing) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chat:overlay-composing', !!composing)
    }
  })

  // Handle screenshot capture for chat
  ipcMain.handle('chat:capture-screenshot', async () => {
    try {
      const { captureScreenshot } = require('./src-main/captureScreenshots');
      const screenshots = await captureScreenshot({ caller: 'chat' });
      
      // The screenshots are already processed by processScreenshotForUpload()
      // and returned as optimized JPEG data URLs, so we can use them directly
      const imageData = screenshots;
      
      return { success: true, images: imageData };
    } catch (error) {
      console.error('[MAIN] Error capturing screenshot for chat:', error);
      return { success: false, error: error.message };
    }
  })

  // Handle chat reset - clear current chat and prepare for new chat
  ipcMain.handle('chat:reset', () => {
    // Forward to main window to reset chat state
    mainWindow.webContents.send('chat:reset-state');
    return { success: true };
  })

  // Handle request for recent chats list
  ipcMain.handle('chat:get-recent-chats', () => {
    // Forward to main window to get recent chats
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chat:get-recent-chats');
    }
    return { success: true, pending: true };
  })

  // Handle recent chats list from main window
  ipcMain.on('chat:recent-chats-updated', (event, recentChats) => {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send('chat:recent-chats-updated', recentChats);
    }
  })

  // Handle loading a specific chat by ID
  ipcMain.handle('chat:load-chat', async (event, chatId) => {
    // Forward to main window to load chat
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('chat:load-chat', chatId);
    }
    return { success: true, pending: true };
  })

  // Handle chat load result from main window
  ipcMain.on('chat:load-chat-result', (event, result) => {
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send('chat:load-chat-result', result);
    }
  })

  // Handle screenshot capture for feedback - captures the display with the focused window
  ipcMain.handle('capture-feedback-screenshot', async () => {
    const { captureFeedbackScreenshot } = require('./src-main/feedback');
    return await captureFeedbackScreenshot(mainWindow);
  })

  ipcMain.on('feedback:open-with-chat-history', (event, payload) => {
    try {
      if (overlayWindow && !overlayWindow.isDestroyed() && event.sender !== overlayWindow.webContents) return
      const text = typeof payload?.text === 'string' ? payload.text : ''
      try { if (overlayWindow && !overlayWindow.isDestroyed()) hideOverlayWindow() } catch (_) {}
      presentMainWindow()
      setTimeout(() => {
        try {
          presentMainWindow()
          mainWindow?.webContents?.send('feedback:open', { text })
        } catch (_) {}
      }, 120)
    } catch (error) {
      console.error('[MAIN] Error opening feedback from chat:', error)
    }
  })





ipcMain.on('create-overlay-if-needed', () => {
  try {
    // Create overlay if it doesn't exist
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      createOverlayWindow();
    }
  } catch (e) {
    console.error('[MAIN] Error creating overlay after sign-in:', e);
  }
})

function hideOverlayWithoutFocusingMain() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  if (returnFocusToMainOnOverlayClose) {
    hideOverlayWindow();
  } else {
    suppressMainFocusAfterOverlayHideUntil = Date.now() + 500;
    try { overlayWindow.blur(); } catch (e) {}
    hideOverlayWindow();
  }
}

function hideOverlayWindow() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  try { overlayWindow.hide() } catch (e) {}
  // Second half of the Space workaround from 5a54fc6 - do not delete it on its
  // own. Showing the panel binds it to the Space it already belongs to, which
  // makes macOS switch Desktops; turning all-workspaces on first binds it to
  // the active Space instead, and this turns it back off. The original did both
  // in one breath (true -> show -> false); the revert now waits until hide, so
  // the panel stays all-workspaces for as long as it is visible.
  if (process.platform === 'darwin') {
    try { overlayWindow.setVisibleOnAllWorkspaces(false, { skipTransformProcessType: true }) } catch (e) {}
  }
}

ipcMain.on('overlay:hide', () => {
  try {
    hideOverlayWithoutFocusingMain();
  } catch (e) {}
})

ipcMain.on('overlay:open-main', (event, view) => {
  try {
    returnFocusToMainOnOverlayClose = false
    if (typeof view === 'string') {
      navigateToView(view)
    } else {
      navigateToView('signup-next')
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      hideOverlayWindow()
    }
    restoreShowAndFocusMainWindow()
  } catch (e) {}
})

// Toggle overlay visibility
ipcMain.on('overlay:toggle', () => {
  try {
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      createOverlayWindow();
    }
    if (!overlayWindow) return;
    
    // Check if overlay is currently visible
    if (overlayWindow.isVisible()) {
      hideOverlayWithoutFocusingMain();
    } else {
      // Show the overlay (ensure current Space on macOS)
      showOverlayOnCurrentSpace();
    }
  } catch (e) {}
});

ipcMain.on('overlay:show', () => {
  try {
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      createOverlayWindow();
    }
    showOverlayOnCurrentSpace();
  } catch (e) {}
});

ipcMain.on('overlay:show-if-hidden', (event, opts) => {
  try {
    const isAuthenticated = stateManager?.isAuthenticated();
    const hasValidAccess = stateManager?.hasValidAccess();
    if (!isAuthenticated || !hasValidAccess) return;
    if (!overlayWindow || overlayWindow.isDestroyed()) createOverlayWindow();
    if (!overlayWindow) return;
    if (!overlayWindow.isVisible()) {
      // Never touch the main window here: if it is open it stays open, if it is
      // hidden it stays hidden. Only hand focus back to main if it actually has it.
      const mainIsFocused = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
      returnFocusToMainOnOverlayClose = mainIsFocused;
      showOverlayOnCurrentSpace({ ...opts, returnFocusToMainOnClose: mainIsFocused });
    }
  } catch (e) {
    console.error('[MAIN] Error in overlay:show-if-hidden:', e);
  }
});

// Overlay dynamic resize
ipcMain.on('overlay:resize', (event, height) => {
  try {
    if (overlayWindow && typeof height === 'number' && isFinite(height)) {
      const bounds = overlayWindow.getBounds();
      const targetDisplay = screen.getDisplayMatching(bounds) || screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y }) || screen.getPrimaryDisplay()
      const work = targetDisplay.workArea
      const workBottom = work.y + work.height
      const MAX_H = 720
      const maxAllowedHeight = Math.max(OVERLAY_COLLAPSED_HEIGHT, Math.min(MAX_H, work.height))
      const clamped = Math.max(OVERLAY_COLLAPSED_HEIGHT, Math.min(maxAllowedHeight, Math.floor(height)));
      const anchoredBottom = Math.min(
        Number.isFinite(overlayResizeAnchorBottom)
        ? overlayResizeAnchorBottom
        : (bounds.y + bounds.height),
        workBottom
      )
      let newY = Math.max(work.y, anchoredBottom - clamped)
      if (newY + clamped > workBottom) {
        newY = workBottom - clamped
      }

      // Grow upward while there is room above; once the top hits the work area, keep it pinned and grow downward.
      // If the window cannot fit between top and bottom, prefer keeping the bottom edge visible.
      overlayWindow.setBounds({
        x: bounds.x,
        y: newY,
        width: bounds.width,
        height: clamped
      }, false);
      overlayResizeAnchorBottom = clamped > work.height ? workBottom : anchoredBottom
    }
  } catch (e) {}
})

ipcMain.on('overlay:move-by', (event, payload) => {
  try {
    if (!overlayWindow || overlayWindow.isDestroyed()) return
    if (overlayWindow.webContents !== event.sender) return
    const dx = payload && typeof payload.dx === 'number' ? payload.dx : 0
    const dy = payload && typeof payload.dy === 'number' ? payload.dy : 0
    if (!dx && !dy) return
    const bounds = overlayWindow.getBounds()
    const nextPoint = { x: Math.round(bounds.x + dx), y: Math.round(bounds.y + dy) }
    const targetDisplay = screen.getDisplayNearestPoint(nextPoint) || screen.getPrimaryDisplay()
    const work = targetDisplay.workArea
    const maxX = work.x + work.width - bounds.width
    const maxY = work.y + work.height - bounds.height
    const nextX = maxX < work.x
      ? work.x
      : Math.min(Math.max(nextPoint.x, work.x), maxX)
    const nextY = maxY < work.y
      ? maxY
      : Math.min(Math.max(nextPoint.y, work.y), maxY)
    overlayWindow.setPosition(nextX, nextY, false)
    persistOverlayPosition(nextX, nextY, bounds.height)
  } catch (e) {}
})

// Handle OS-level quit events properly - especially important for macOS
app.on('before-quit', () => {
  // Flag that we're actually quitting, not just closing windows
  app.isQuitting = true;

  // Persist queued telemetry and stamp the backlog as a clean exit. A backlog
  // that comes back without that stamp is how the next session learns this one
  // was killed rather than quit.
  try {
    flushTelemetryForShutdown();
  } catch (error) {
    log.warn('[telemetry] Shutdown flush failed:', error?.message || error);
  }

  // Clean up resources
  if (screenshotInterval) {
    clearInterval(screenshotInterval);
  }
  if (processMetricsInterval) {
    clearInterval(processMetricsInterval)
    processMetricsInterval = null
  }
  
  // Stop auth server
  stopAuthServer();

  shutdownLocalModelForQuit();
  
  // Clean up state (timeouts and save pause state if needed)
  stateManager?.cleanupOnQuit();
})

////// TRAY /////

// Single source for the tray icon, its tooltip, and the status line at the top of the tray menu.
function getTrayStatus(isActuallyRecording) {
  const loggedIn = stateManager?.isAuthenticated() ?? false;
  const isPaused = stateManager?.isPaused() ?? false;
  const hasScreenPermission = stateManager?.hasScreenCapturePermission() ?? false;
  const hasWindowsPermission = stateManager?.hasWindowsPermission() ?? false;
  const hasValidAccess = stateManager?.hasValidAccess() ?? false;
  const isSystemIdle = stateManager?.isSystemIdle() ?? false;
  const isOnboardingHold = stateManager?.isOnboardingHoldActive?.() === true;

  if (isActuallyRecording && !isSystemIdle) return { recording: true, label: 'Recording' };
  // A new account before setup is finished. A pause the user set meanwhile still reads as Paused.
  if (isOnboardingHold && loggedIn && hasValidAccess && !isPaused) {
    // Still waiting for the account's settings: it may not be a new account at all.
    if (stateManager?.isOnboardingHoldPending?.() === true) return { recording: false, label: 'Loading settings' };
    return { recording: false, label: 'Finish setup to record' };
  }
  // Screen locked or system suspended (but still recording in background)
  if (isSystemIdle && loggedIn && hasValidAccess) return { recording: false, label: 'System Idle' };
  if (!hasScreenPermission) return { recording: false, label: 'No Screen Capture Permission' };
  if (!loggedIn) return { recording: false, label: 'Not Logged In' };
  if (!hasValidAccess) return { recording: false, label: 'Account Inactive' };
  if (isPaused) return { recording: false, label: 'Paused' };
  // Doesn't block recording, so it must not hide the states above
  if (!hasWindowsPermission) return { recording: false, label: 'No Active Applications Permission' };
  // Should be recording, but capture isn't running (usually briefly)
  return { recording: false, label: 'Not Recording' };
}

// Function to update the tray icon based on recording state
function updateTrayIcon(isActuallyRecording) {
  // Safety check - ensure tray exists before trying to update it
  if (!tray) {
    return
  }

  trayIsRecording = isActuallyRecording;
  const status = getTrayStatus(isActuallyRecording);
  const iconPath = status.recording ? trayIconRecordingPath : trayIconPausedPath;

  // Load and set the appropriate icon
  let icon = nativeImage.createFromPath(iconPath)

  if (process.platform === 'darwin') {
    icon.setTemplateImage(true)
  }

  tray.setImage(icon)

  // Clear any previous title (macOS specific)
  if (process.platform === 'darwin') {
    tray.setTitle('')
  }

  // Update context menu on Linux to reflect current state
  if (process.platform === 'linux') {
    const contextMenu = buildContextMenu()
    tray.setContextMenu(contextMenu)
  }

  tray.setToolTip(`DoneThat - ${status.label}`)
}

// Function to navigate to a specific view
function navigateToView(viewName) {
  // Only show/position window if it's not already visible
  if (!mainWindow.isVisible()) {
    presentMainWindow();
  } else {
    restoreShowAndFocusMainWindow();
  }
  mainWindow.webContents.send('navigate', viewName);
}

// Build the application menu bar template from current stateManager flags.
function buildAppMenuTemplate() {
  const isLoggedIn = stateManager?.isAuthenticated() ?? false;
  const isPaused = stateManager?.isPaused() ?? false;
  const hasPermission = stateManager?.hasScreenCapturePermission() ?? false;
  const hasValidAccess = stateManager?.hasValidAccess() ?? false;
  // While setup holds recording nothing records, so pausing means nothing and
  // Don waits too (the top bar hides the same controls).
  const onboardingHeld = isOnboardingHeld();
  const manualPauseAllowed = (stateManager?.isManualPauseAllowed ? stateManager.isManualPauseAllowed() : true) && !onboardingHeld;
  
  const template = [];
  
  // File menu
  const fileMenu = {
    label: 'File',
    submenu: [
      {
        label: 'Home',
        click: () => navigateToView('signup-next')
      },
      {
        label: 'Setup',
        click: () => navigateToView('settings'),
        enabled: isLoggedIn
      },
      { type: 'separator' },
      {
        label: 'Web Portal',
        click: () => {
          const { shell } = require('electron');
          shell.openExternal('https://app.donethat.ai');
        }
      },
      { type: 'separator' },
      {
        label: 'Quit',
        accelerator: 'CmdOrCtrl+Q',
        click: () => app.quit()
      }
    ]
  };
  
  // Recording menu
  const recordingMenu = {
    label: 'Recording',
    submenu: [
      {
        label: 'Pause for 5 minutes',
        click: () => stateManager?.pauseRecording(5 * 60 * 1000, mainWindow),
        enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
      },
      {
        label: 'Pause for 15 minutes',
        click: () => stateManager?.pauseRecording(15 * 60 * 1000, mainWindow),
        enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
      },
      {
        label: 'Pause for 30 minutes',
        click: () => stateManager?.pauseRecording(30 * 60 * 1000, mainWindow),
        enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
      },
      {
        label: 'Pause for 1 hour',
        click: () => stateManager?.pauseRecording(60 * 60 * 1000, mainWindow),
        enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
      },
      {
        label: 'Pause for today',
        click: () => stateManager?.pauseForToday(mainWindow),
        enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
      },
      {
        label: 'Resume',
        click: () => startRecording(),
        enabled: isLoggedIn && isPaused && hasPermission && hasValidAccess && manualPauseAllowed
      }
    ]
  };
  
  // Account menu
  const accountMenu = {
    label: 'Account',
    submenu: [
      {
        label: 'Logout',
        click: () => {
          if (mainWindow) {
            mainWindow.webContents.send('logout');
          }
        },
        enabled: isLoggedIn
      }
    ]
  };
  
  // Help menu
  const helpMenu = {
    label: 'Help',
    submenu: [
      {
        label: 'Open Don',
        accelerator: getHotkeyAccelerator(),
        enabled: !onboardingHeld,
        click: () => {
          try {
            showOverlayOnCurrentSpace();
          } catch (e) {}
        }
      },
      {
        label: 'Support',
        click: () => {
          const { shell } = require('electron');
          shell.openExternal('https://donethat.ai/support');
        }
      }
    ]
  };
  // Add standard Edit menu for system-wide copy/paste/dictation support
  const editMenu = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ]
  };
  
  // Window menu to support standard shortcuts like Cmd/Ctrl+W (close)
  const windowMenu = {
    label: 'Window',
    submenu: [
      { role: 'minimize' },
      // Explicit accelerator ensures it works reliably across platforms
      { role: 'close', accelerator: 'CmdOrCtrl+W' }
    ]
  };
  
  // Push menus to template
  template.push(fileMenu, editMenu, windowMenu, recordingMenu, accountMenu, helpMenu);

  return template;
}

// Immediately rebuild and install the application menu. Callers should normally go
// through refreshMenus()/applyMenuRefresh() so this never runs while a menu is open.
function rebuildApplicationMenu() {
  const menu = Menu.buildFromTemplate(buildAppMenuTemplate());
  // Flag the menu bar as open while the user browses it, so a state change can't
  // replace it mid-display (the crash). A boolean is idempotent, so extra
  // menu-will-show events (e.g. Windows submenu navigation) can't leak the count.
  menu.on('menu-will-show', () => { menuBarOpen = true; });
  menu.on('menu-will-close', () => { menuBarOpen = false; onMenuClosed(); });
  Menu.setApplicationMenu(menu);
}

// Build the tray context menu from current stateManager flags. Rebuilt fresh on
// every open, so it is always current; it does not touch the application menu.
function buildContextMenu({ trayHint = false } = {}) {
  const isLoggedIn = stateManager?.isAuthenticated() ?? false;
  const isPaused = stateManager?.isPaused() ?? false;
  const hasPermission = stateManager?.hasScreenCapturePermission() ?? false;
  const hasValidAccess = stateManager?.hasValidAccess() ?? false;
  // Held for setup: no pause/resume and no Don, as in the top bar.
  const onboardingHeld = isOnboardingHeld();
  const manualPauseAllowed = (stateManager?.isManualPauseAllowed ? stateManager.isManualPauseAllowed() : true) && !onboardingHeld;

  // Start with basic template
  const template = []

  if (trayHint) {
    template.push({ label: 'DoneThat keeps running here', enabled: false })
  }
  // Recompute rather than reuse the icon's label: some state changes (e.g. the
  // startup windows permission check) don't go through updateTrayIcon.
  if (trayIsRecording !== null) {
    template.push({ label: getTrayStatus(trayIsRecording).label, enabled: false })
  }
  if (template.length) {
    template.push({ type: 'separator' })
  }

  // Add "Open App" as the first option for all platforms
  template.push({
    label: 'Open App',
    click: () => navigateToView('signup-next')
  },
    {
      label: 'Ask Don',
      enabled: isLoggedIn && hasValidAccess && !onboardingHeld,
      click: () => {
        // Only show overlay if authenticated and has valid access
        if (!stateManager?.isAuthenticated()) {
          return;
        }
        if (!stateManager?.hasValidAccess()) {
          return;
        }
        try { showOverlayOnCurrentSpace() } catch (e) { }
      }
    },
    { type: 'separator' },
    // Add "Open Web Portal" option
    {
      label: 'Open Web Portal',
      click: () => {
        const { shell } = require('electron');
        shell.openExternal('https://app.donethat.ai');
      }
    },
    { type: 'separator' },
  )

  // Add pause options
  template.push(
    {
      label: 'Pause for 5 minutes',
      click: () => stateManager?.pauseRecording(5 * 60 * 1000, mainWindow),
      enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
    },
    {
      label: 'Pause for 15 minutes',
      click: () => stateManager?.pauseRecording(15 * 60 * 1000, mainWindow),
      enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
    },
    {
      label: 'Pause for 30 minutes',
      click: () => stateManager?.pauseRecording(30 * 60 * 1000, mainWindow),
      enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
    },
    {
      label: 'Pause for 1 hour',
      click: () => stateManager?.pauseRecording(60 * 60 * 1000, mainWindow),
      enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
    },
    {
      label: 'Pause for today',
      click: () => stateManager?.pauseForToday(mainWindow),
      enabled: isLoggedIn && !isPaused && hasPermission && hasValidAccess && manualPauseAllowed
    },
    {
      label: 'Resume',
      click: () => startRecording(),
      enabled: isLoggedIn && isPaused && hasPermission && hasValidAccess && manualPauseAllowed
    }
  )

  // Add separator before logout
  template.push(
    { type: 'separator' }
  );

  // Always show logout option but disable if not logged in
  template.push(
    {
      label: 'Logout',
      click: () => {
        if (mainWindow) {
          mainWindow.webContents.send('logout');
        }
      },
      enabled: isLoggedIn
    }
  );

  // Add quit option at the end
  template.push(
    {
      label: 'Quit',
      click: () => app.quit()
    }
  )

  return Menu.buildFromTemplate(template)
}

// Central function to evaluate and adjust recording state based on all factors
let hasShownInactiveBanner = false;

// main-state calls this whenever the onboarding hold turns on or off.
function notifyOnboardingHoldState(held) {
  try {
    if (mainWindow && !mainWindow.isDestroyed?.()) mainWindow.webContents.send('onboarding:hold-state', held);
  } catch (_) {}
  // Don waits for setup too: close it if it was open when the hold began.
  try {
    if (held && overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
      hideOverlayWithoutFocusingMain();
    }
  } catch (_) {}
}

function checkAndAdjustRecording(source = 'unknown') {
    // Self-heal stale screen-permission state from macOS TCC before we read it.
    // This catches the case where a previous transient desktopCapturer flake
    // flipped the cached state to "denied" even though access is actually granted.
    reconcileScreenPermissionFromTCC(source);
    maybeScheduleHeartbeatPermissionSample(source);

    const isCurrentlyRecording = isCapturing();

    // Determine if we should be recording based on current conditions
    const isAuthenticated = stateManager?.isAuthenticated();
    const hasValidAccess = stateManager?.hasValidAccess();
    const shouldBeRecording = stateManager?.getRecordingBlocker() === null;
    const now = Date.now()
    const sincePrevMs = lastRecordingAdjustAt > 0 ? (now - lastRecordingAdjustAt) : -1
    lastRecordingAdjustAt = now
    recordSignal('recording_adjust_called', {
      source,
      sincePrevMs,
      changedState: isCurrentlyRecording !== shouldBeRecording
    })
    
    // to capture some cases where auth is loaded later
    // but not recording it's not triggering above function because
    // isCurrentlyRecording is false
    updateTrayIcon(isCurrentlyRecording && shouldBeRecording);
    sendOverlayState();
    
    // Update application menu when recording state changes
    refreshMenus();

    // Show sticky banner if account is inactive (once per inactive period)
    if (isAuthenticated && !hasValidAccess && !hasShownInactiveBanner) {
      try {
        if (mainWindow) {
          mainWindow.webContents.send('request-notification', {
            id: 'subscription-inactive',
            // Shown to new card-up-front signups, expired trials and lapsed or
            // past-due subscriptions alike, so the copy must not assume any one.
            title: 'Recording paused',
            message: 'Recording is paused until your subscription is active.',
            sticky: true,
            action: { label: 'Open subscription', channel: 'overlay:open-main', payload: 'subscription' }
          });
          hasShownInactiveBanner = true;
        }
      } catch (e) {}
    } else if (hasValidAccess && hasShownInactiveBanner) {
      // Access restored (e.g. user subscribed) - dismiss the sticky banner and
      // re-arm it so a later lapse shows it again without needing a restart.
      hasShownInactiveBanner = false;
      try {
        if (mainWindow) mainWindow.webContents.send('inapp:hide');
      } catch (e) {}
    }

    // Regular start/stop logic
    if (isCurrentlyRecording && !shouldBeRecording) {
      stopRecording();
    } else if (!isCurrentlyRecording && shouldBeRecording) {
      startRecording();
    }
  // Notify overlay about state for icon updates
  sendOverlayState();
}

// The setup flow's one immediate capture waits this long after the click, so
// it shows the screen that follows (the setup flow's next step), not the one
// that was clicked.
const ONBOARDING_CAPTURE_DELAY_MS = 3000;
let onboardingCaptureTimer = null;

function cancelOnboardingImmediateCapture() {
  if (!onboardingCaptureTimer) return;
  clearTimeout(onboardingCaptureTimer);
  onboardingCaptureTimer = null;
}

// Captures once after the delay, only if the same account is still signed in
// and nothing (pause, sign-out, permission, a new hold) stops recording by then.
function scheduleOnboardingImmediateCapture(uid) {
  cancelOnboardingImmediateCapture();
  onboardingCaptureTimer = setTimeout(() => {
    onboardingCaptureTimer = null;
    try {
      if (!stateManager || stateManager.getSignedInUid?.() !== uid) {
        log.info('[onboarding] immediate capture skipped: account changed');
        return;
      }
      const blocker = stateManager.getRecordingBlocker();
      if (blocker || !isCapturing()) {
        log.info(`[onboarding] immediate capture skipped (${blocker || 'not-recording'})`);
        return;
      }
      captureNow();
    } catch (error) {
      log.warn('[onboarding] immediate capture failed:', error?.message || error);
    }
  }, ONBOARDING_CAPTURE_DELAY_MS);
}

// Setup flow in the web app ("desktop:start-recording", relayed by the host
// renderer), sent once the privacy step has an outcome and again at Finish.
// Releases the onboarding hold for this run, starts recording if everything
// else allows it and captures once, ONBOARDING_CAPTURE_DELAY_MS later. Pause,
// permissions and access are never changed here; when one of them blocks
// recording the reply says which (the same reason checkAndAdjustRecording
// went by).
// Only setup that is running on this machine may force a capture: the hold is
// active now (also while the account's first settings are still awaited), or
// was this session (the server's false can land first, since the web app
// records the step before it sends start-recording). Any other account is
// answered ok without touching recording. A repeat (Finish) never captures again.
ipcMain.handle('onboarding:start-recording', () => {
  if (!stateManager) return { ok: false, reason: 'not-ready' };
  const wasHeld = stateManager.isOnboardingHoldActive?.() === true;
  const setupFinishing = wasHeld || stateManager.wasOnboardingHeldThisSession?.() === true;
  if (!setupFinishing) return { ok: true, captureStarted: false };

  stateManager.releaseOnboardingHold();
  checkAndAdjustRecording('onboarding-start');

  const blocker = stateManager.getRecordingBlocker();
  if (blocker) return { ok: false, reason: blocker };
  if (!isCapturing()) return { ok: false, reason: 'not-recording' };

  // One immediate capture per account session; a repeat just records on.
  if (!stateManager.takeOnboardingImmediateCapture()) return { ok: true, captureStarted: false };
  scheduleOnboardingImmediateCapture(stateManager.getSignedInUid?.() ?? null);
  return { ok: true, captureStarted: true, captureDelayMs: ONBOARDING_CAPTURE_DELAY_MS };
});

// Passive OS permission reads for the setup flow's recording sources. Neither
// call raises a prompt. macOS only: screen reads "denied" for an app that was
// never asked, so `screenAsked` says whether this machine ever showed the ask.
// Windows microphone state comes from the app's own check (getUserMedia), not
// from here.
ipcMain.handle('onboarding:os-permission-status', () => {
  const status = { screen: null, screenAsked: false, microphone: null };
  if (process.platform !== 'darwin') return status;
  status.screen = getMacScreenAccessStatus();
  status.screenAsked = wasMacScreenPermissionAsked();
  try {
    const { systemPreferences } = require('electron');
    status.microphone = systemPreferences.getMediaAccessStatus('microphone');
  } catch (_) {}
  return status;
});

// The top bar shows "Finish setup to record" while held (not while the
// account's first settings are still loading; see onboardingHold.js).
ipcMain.handle('onboarding:get-hold-state', () => stateManager?.isOnboardingHoldShown?.() === true);

// Add IPC handler for resume action
ipcMain.on('resumeRecording', (event) => {
  if (stateManager?.isManualPauseAllowed && !stateManager.isManualPauseAllowed()) {
    return;
  }
  startRecording();
});

ipcMain.handle('get-platform-info', () => {
  const os = require('os');
  return {
    os_name: process.platform,
    os_version: process.getSystemVersion ? process.getSystemVersion() : os.release(),
    os_arch: process.arch,
    memory_gb: Math.round(os.totalmem() / (1024 * 1024 * 1024)),
    cpu_cores: os.cpus().length,
    hostname: os.hostname().replace(/\..+$/, '') 
  };
});

// Secure handler for opening external links
ipcMain.handle('open-external', async (event, url) => {
  if (url && (url.startsWith('http:') || url.startsWith('https:') || url.startsWith('mailto:'))) {
    try {
      await require('electron').shell.openExternal(url);
      return { success: true };
    } catch (e) {
      log.error('Failed to open external URL:', e);
      return { success: false, error: e.message };
    }
  }
  return { success: false, error: 'Invalid URL scheme' };
});

////// SHARE IMAGES (portal) /////

// The web app's share cards ("Copy image", "Download"). Only PNG data URLs,
// capped in size; nothing else crosses this bridge.
const SHARE_IMAGE_PREFIX = 'data:image/png;base64,'
const SHARE_IMAGE_MAX_BYTES = 15 * 1024 * 1024

function shareImageFromDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith(SHARE_IMAGE_PREFIX)) return null
  if (dataUrl.length > SHARE_IMAGE_MAX_BYTES * 1.4) return null
  const image = nativeImage.createFromDataURL(dataUrl)
  return image.isEmpty() ? null : image
}

ipcMain.handle('share:copy-image', async (event, dataUrl) => {
  const image = shareImageFromDataUrl(dataUrl)
  if (!image) return { success: false, error: 'Invalid image' }
  require('electron').clipboard.writeImage(image)
  return { success: true }
})

ipcMain.handle('share:save-image', async (event, payload) => {
  const image = shareImageFromDataUrl(payload && payload.dataUrl)
  if (!image) return { success: false, error: 'Invalid image' }
  const name = String((payload && payload.filename) || 'donethat.png').replace(/[^\w.\- ]+/g, '').slice(0, 80) || 'donethat.png'
  const owner = BrowserWindow.fromWebContents(event.sender.hostWebContents || event.sender) || undefined
  const { canceled, filePath } = await require('electron').dialog.showSaveDialog(owner, {
    defaultPath: name.endsWith('.png') ? name : `${name}.png`,
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  })
  if (canceled || !filePath) return { success: false, canceled: true }
  try {
    await require('fs').promises.writeFile(filePath, image.toPNG())
    return { success: true }
  } catch (e) {
    log.error('Failed to save share image:', e)
    return { success: false, error: e.message }
  }
})

////// WINDOWS /////

// Separate window creation from showing
function createWindow() {
  if (!mainWindow) {
    // Use a standard, larger default size for all platforms
    const windowWidth = 1200; // Increased from 1024
    const windowHeight = 750; // Increased from 720
    
    mainWindow = new BrowserWindow({
      width: windowWidth,
      height: windowHeight,
      // Use a standard framed window on all platforms
      frame: true,
      resizable: true,
      minWidth: 900, // Increased from 800
      minHeight: 580, // Increased from 560
      // Make window movable on all platforms
      movable: true,
      show: false,
      // Show in taskbar/dock so it's a normal app window
      skipTaskbar: false,
      fullscreenable: false, // Prevent full screen toggle
      // Enable high DPI scaling on all platforms
      enableHighDpiScaling: true,
      // Keep main window opaque so the native titlebar/menu are always visible
      backgroundColor: themeController.windowBackground(),
      transparent: false,
      webPreferences: {
        nodeIntegration: false,    // SECURED
        contextIsolation: true,    // SECURED
        preload: path.join(__dirname, 'src-main', 'preload.js'), // NEW PRELOAD
        partition: 'persist:donethat',
        webSecurity: true,
        webviewTag: true,
        // Add these to ensure proper persistence
        enableRemoteModule: false,
        sandbox: true,             // SECURED
        // This is important for IndexedDB persistence
        backgroundThrottling: false,
        // Enable context menus and copy-paste
        spellcheck: false
      }
    })

    // Keep the main renderer unthrottled for capture reliability, but allow
    // embedded webviews to throttle when backgrounded.
    mainWindow.webContents.on('did-attach-webview', (_event, webContents) => {
      try {
        if (webContents && typeof webContents.setBackgroundThrottling === 'function') {
          webContents.setBackgroundThrottling(true);
        }
      } catch (e) {
        log.warn('Failed to enable background throttling for attached webview:', e?.message || e);
      }
    });

    // Sandboxed renderer needs explicit approval for capture permissions used by audio-recorder.js.
    // The portal webview and chat overlay share this session, so they land here too: copy buttons in
    // the embedded web app go through navigator.clipboard, which needs clipboard-sanitized-write.
    mainWindow.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
      if (permission === 'clipboard-sanitized-write') {
        const requestingUrl = details?.requestingUrl || webContents?.getURL?.()
        if (isTrustedPortalOrigin(requestingUrl)) {
          callback(true);
          return;
        }
        console.warn(`Blocked clipboard write from untrusted origin: ${requestingUrl}`);
        callback(false);
        return;
      }

      const trustedMainId = mainWindow?.webContents?.id
      if (!trustedMainId || webContents.id !== trustedMainId) {
        console.warn(`Blocked permission request from untrusted renderer (permission=${permission}, wcId=${webContents.id})`);
        callback(false);
        return;
      }

      const allowedPermissions = ['media', 'display-capture']; 
      
      if (allowedPermissions.includes(permission)) {
        callback(true); // Approve
      } else {
        console.warn(`Blocked permission request for: ${permission}`);
        callback(false); // Deny
      }
    });

    mainWindowLoadWatchdog.watch(mainWindow.webContents)
    mainWindow.loadFile('./src/index.html')

    // Debug inspector
    if (DEBUG) {
      mainWindow.webContents.openDevTools();
    }

    // Decide startup visibility once both auth bootstrap and renderer readiness are known.
    mainWindow.once('ready-to-show', async () => {
      startupMainWindowReady = true;
      maybeShowStartupWindowForUnauthenticated();
      const shouldForceFocusAfterPermissionRestart = await consumePendingPermissionPostRestartFocusMarker()
      if (shouldForceFocusAfterPermissionRestart) {
        presentMainWindow()
      }

      mainWindow.webContents.send('screenCapturePermission', {
        hasPermission: stateManager?.hasScreenCapturePermission(),
        source: 'initial-state'
      });
      
      // Initialize capture with auth error handler
      initCapture(
        mainWindow,
        handleCaptureAuthErrors,
        stateManager.getIdToken,
        stateManager.getClientTelemetryEnabled,
        stateManager
      );
      if (!startupInputDataListenerRegistered) {
        startupInputDataListenerRegistered = true;
        ipcMain.on('updateInputDataSettings', () => {
          setTimeout(() => {
            maybeShowStartupWindowForUnauthenticated();
          }, 0);
        });
      }

      // Initialize permission handlers
      initScreenCapturePermissionHandling(mainWindow, stateManager, checkAndAdjustRecording, sendOverlayState);
      initWindowsPermissionHandling(mainWindow, stateManager, checkAndAdjustRecording, sendOverlayState);

      // Passive initial check for Windows (active apps) permission and notify renderer
      try {
        const winPerm = await checkWindowsPermission('initial-passive-check');
        stateManager?.updateWindowsPermission(winPerm);
        try { mainWindow.webContents.send('windowsPermission', { hasPermission: !!winPerm, source: 'initial-passive-check' }); } catch (e) {}
      } catch (e) {}
      maybeShowStartupWindowForUnauthenticated();

      // Renderer will handle opening the window if a permission is missing based on emitted events
    })

    // Remove macOS-specific auto-hide on blur to behave like a normal window
    
    // Handle close event for Windows/Linux - don't quit the app, just hide the window
    mainWindow.on('close', (event) => {
      // Prevent window from being closed completely if not quitting the app
      if (!app.isQuitting) {
        event.preventDefault();
        try { mainWindow.webContents.send('app:window-hidden'); } catch (_) {}
        mainWindow.hide();
        // On all platforms: only hide from dock/taskbar when user explicitly closes to tray (not on minimize)
        if (process.platform === 'darwin') {
          try { app.dock.hide(); } catch (e) {}
        } else {
          try { mainWindow.setSkipTaskbar(true); } catch (e) {}
        }
        maybeShowTrayHint();
        return false;
      }
      return true;
    });

    // Waking from sleep is the case that exposed this: macOS can kill the
    // embedded webview's renderer while the machine is asleep, and the app now
    // keeps that webview instead of rebuilding it on the next show, so nothing
    // noticed it was dead. The renderer checks and rebuilds if needed.
    try {
      powerMonitor.on('resume', () => {
        try { mainWindow?.webContents?.send('app:power-resume'); } catch (_) {}
      });
      powerMonitor.on('unlock-screen', () => {
        try { mainWindow?.webContents?.send('app:power-resume'); } catch (_) {}
      });
    } catch (_) {}

    // Ensure Dock icon is visible whenever the main window is shown (macOS)
    mainWindow.on('show', () => {
      try { mainWindow.webContents.send('app:window-shown'); } catch (_) {}
      if (process.platform === 'darwin') {
        try { app.dock.show(); } catch (e) {}
      } else {
        // Ensure taskbar presence on Windows/Linux
        try { mainWindow.setSkipTaskbar(false); } catch (e) {}
      }
      // Notify renderer to reload the embedded webview when app window is shown/unhidden,
      // but only if at least RELOAD_MIN_INTERVAL_MS has passed since last reload
      try {
        const now = Date.now();
        if (!lastWebviewReloadAt || (now - lastWebviewReloadAt) > RELOAD_MIN_INTERVAL_MS) {
          if (now < suppressWebviewReloadUntil) {
            // Skip reload during active auth window
            return;
          }
          try { mainWindow.webContents.send('webview:reload'); } catch (e) {}
          recordSignal('webview_activity', {
            event: 'reload',
            reason: 'window-show',
            sincePrevMs: lastWebviewActivityAt > 0 ? (now - lastWebviewActivityAt) : -1
          })
          lastWebviewActivityAt = now
              lastWebviewReloadAt = now;
        }
      } catch (e) {}
    });

    // Conditionally request webview reload when the main window gains focus
    mainWindow.on('focus', () => {
      try {
        if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible()) {
          returnFocusToMainOnOverlayClose = true; // user brought main forward while chat open
        }
        if (Date.now() < suppressMainFocusAfterOverlayHideUntil) {
          mainWindow.blur();
          return;
        }
        const now = Date.now();
        if (now < suppressWebviewReloadUntil) return;
        if (!lastWebviewReloadAt || (now - lastWebviewReloadAt) > RELOAD_MIN_INTERVAL_MS) {
          try { mainWindow.webContents.send('webview:reload'); } catch (e) {}
          recordSignal('webview_activity', {
            event: 'reload',
            reason: 'window-focus',
            sincePrevMs: lastWebviewActivityAt > 0 ? (now - lastWebviewActivityAt) : -1
          })
          lastWebviewActivityAt = now
          lastWebviewReloadAt = now;
        }
      } catch (e) {}
    });

    // Enable context menus
    mainWindow.webContents.on('context-menu', (event, params) => {
      // Allow default context menu behavior
    event.preventDefault();
    // Create a simple context menu with copy/paste
    const { Menu, MenuItem } = require('electron');
    const contextMenu = new Menu();
    
    if (params.selectionText) {
      contextMenu.append(new MenuItem({ role: 'copy' }));
    }
    if (params.isEditable) {
      contextMenu.append(new MenuItem({ role: 'paste' }));
      contextMenu.append(new MenuItem({ role: 'cut' }));
      contextMenu.append(new MenuItem({ role: 'selectAll' }));
    }
    
    if (contextMenu.items.length > 0) {
      contextMenu.popup({ window: mainWindow });
    }
    });
  }
}

// Minimal overlay window setup
function createOverlayWindow() {
  // The page can still ask for it while the app quits; a window made then would keep the app running.
  if (!overlayWindow && !app.isQuitting) {
    const isPlatformMac = process.platform === 'darwin';
    // Compute an initial position explicitly to avoid Electron's default centering
    const margin = 16;
    const defaultWidth = 520;
    const defaultHeight = DEBUG ? 260 : OVERLAY_COLLAPSED_HEIGHT; // Taller in debug so chat/debug output is visible
    let initX;
    let initY;
    try {
      if (overlayPositionUserSet && savedOverlayPosition && Number.isFinite(savedOverlayPosition.x) && (Number.isFinite(savedOverlayPosition.y) || Number.isFinite(savedOverlayPosition.bottom))) {
        const hasBottom = Number.isFinite(savedOverlayPosition.bottom)
        initX = Math.round(savedOverlayPosition.x);
        initY = Math.round(hasBottom ? (savedOverlayPosition.bottom - defaultHeight) : savedOverlayPosition.y);
      } else {
        const cursorPoint = screen.getCursorScreenPoint();
        let targetDisplay = screen.getDisplayNearestPoint(cursorPoint) || screen.getPrimaryDisplay();
        const trayBounds = tray?.getBounds();
        if (trayBounds) {
          const allDisplays = screen.getAllDisplays();
          const found = allDisplays.find(d => {
            const b = d.bounds;
            return trayBounds.x >= b.x && trayBounds.x < b.x + b.width && trayBounds.y >= b.y && trayBounds.y < b.y + b.height;
          });
          if (found) targetDisplay = found;
        }
        const work = targetDisplay.workArea;
        initX = Math.floor(work.x + (work.width / 2) - (defaultWidth / 2));
        initY = Math.floor(work.y + work.height - defaultHeight - margin);
      }
    } catch (e) {}

    overlayWindow = new BrowserWindow({
      width: defaultWidth,
      height: defaultHeight,
      x: initX,
      y: initY,
      frame: false,
      roundedCorners: false,
      resizable: false,
      movable: true,
      show: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: true,
      fullscreenable: false,
      transparent: true,
      backgroundColor: '#00000000',
      ...(isPlatformMac ? { type: 'panel' } : {}),
      webPreferences: {
        nodeIntegration: false,    // SECURED
        contextIsolation: true,    // SECURED
        partition: 'persist:donethat',
        sandbox: true,             // SECURED
        preload: path.join(__dirname, 'src-main', 'preload.js'), // NEW PRELOAD
        // Keep the renderer awake even when the overlay is not the active window.
        // As an always-on-top panel floating over other apps (especially native
        // fullscreen Spaces), macOS reports it as occluded/backgrounded, which would
        // otherwise throttle/suspend input handling and rAF — making it impossible to
        // type and freezing the mascot. Matches the main window.
        backgroundThrottling: false,
        spellcheck: true
      },
      ...(isPlatformMac ? { acceptFirstMouse: true } : {})
    })

    overlayWindow.loadFile(path.join(__dirname, 'src', 'chat.html'))

    try { overlayWindow.setHasShadow(false) } catch (_) {}

    // Debug inspector and console piping for overlay (same as main window)
    if (DEBUG) {
      overlayWindow.webContents.openDevTools();
    }

    overlayWindow.once('ready-to-show', () => {
      positionOverlayWindow()

      sendOverlayState()
    })

    overlayWindow.webContents.once('did-finish-load', () => {
      if (applyLiquidGlass(overlayWindow)) {
        try { overlayWindow.webContents.send('liquid-glass-active'); } catch (_) {}
      }
    });

    // The mascot is a Rive state machine with `autoplay: true`, and this window
    // deliberately runs unthrottled (see backgroundThrottling above), so nothing
    // stops it animating while the overlay sits hidden - which keeps the GPU
    // process compositing a transparent always-on-top window nobody can see.
    // Drive it from the window's own show/hide rather than `visibilitychange`,
    // which is exactly what occlusion makes unreliable here.
    const sendOverlayVisibility = (visible) => {
      try {
        overlayWindow?.webContents?.send('overlay:visibility', { visible });
      } catch (_) {}
    };
    overlayWindow.on('show', () => sendOverlayVisibility(true));
    overlayWindow.on('hide', () => sendOverlayVisibility(false));
    // The window is created with `show: false`, so the mascot would otherwise
    // autoplay from load until the first time the overlay is opened.
    overlayWindow.webContents.once('did-finish-load', () => {
      sendOverlayVisibility(!!overlayWindow?.isVisible?.());
    });

    overlayWindow.on('blur', () => {
      try { overlayWindow.setAlwaysOnTop(true) } catch (e) {}
    })

    // Removed focus event that was causing auto-expansion on drag

    overlayWindow.on('closed', () => {
      if (overlayDisplayMetricsListener) {
        try { screen.removeListener('display-metrics-changed', overlayDisplayMetricsListener) } catch (_) {}
        overlayDisplayMetricsListener = null
      }
      overlayResizeAnchorBottom = null
      overlayWindow = null
      // A closed overlay cannot report that it stopped composing
      try { mainWindow?.webContents?.send('chat:overlay-composing', false) } catch (_) {}
    })

    // Enable context menus (copy/paste) for overlay window
    overlayWindow.webContents.on('context-menu', (event, params) => {
      event.preventDefault();
      const { Menu, MenuItem } = require('electron');
      const cm = new Menu();
      if (params.selectionText && params.selectionText.length > 0) {
        cm.append(new MenuItem({ role: 'copy' }));
      }
      if (params.isEditable) {
        cm.append(new MenuItem({ role: 'paste' }));
        cm.append(new MenuItem({ role: 'cut' }));
        cm.append(new MenuItem({ role: 'selectAll' }));
      }
      if (cm.items.length > 0) {
        cm.popup({ window: overlayWindow });
      }
    });

    if (!overlayDisplayMetricsListener) {
      overlayDisplayMetricsListener = () => {
        if (overlayWindow && overlayWindow.isVisible()) {
          positionOverlayWindow()
        }
      }
      screen.on('display-metrics-changed', overlayDisplayMetricsListener)
    }
  }
}

function positionOverlayWindow() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  const margin = 16

  // Determine the active (current cursor) display
  const cursorPoint = screen.getCursorScreenPoint()
  const targetDisplay = screen.getDisplayNearestPoint(cursorPoint) || screen.getPrimaryDisplay()
  const work = targetDisplay.workArea

  const winBounds = overlayWindow.getBounds()
  let x, y

  const hasSaved = savedOverlayPosition && Number.isFinite(savedOverlayPosition.x) && (Number.isFinite(savedOverlayPosition.y) || Number.isFinite(savedOverlayPosition.bottom))
  const isSameDisplay = hasSaved && savedOverlayPosition.displayId && savedOverlayPosition.displayId === targetDisplay.id

  if (overlayPositionUserSet && isSameDisplay) {
    // Restore saved position on the same display, clamped to work area
    const hasBottom = Number.isFinite(savedOverlayPosition.bottom)
    const hasY = Number.isFinite(savedOverlayPosition.y)
    const virtualY = hasBottom ? savedOverlayPosition.bottom - winBounds.height : (hasY ? savedOverlayPosition.y : undefined)
    x = Math.round(savedOverlayPosition.x)
    y = Math.round(virtualY ?? (work.y + work.height - winBounds.height - margin))

    const maxX = work.x + work.width - winBounds.width
    const maxY = work.y + work.height - winBounds.height
    x = Math.min(Math.max(x, work.x), Math.max(work.x, maxX))
    y = Math.min(Math.max(y, work.y), Math.max(work.y, maxY))
  } else {
    // Default: bottom-center on current cursor display
    x = Math.floor(work.x + (work.width / 2) - (winBounds.width / 2))
    y = Math.floor(work.y + work.height - winBounds.height - margin)
  }

  try { overlayWindow.setPosition(x, y, false) } catch (e) {}
  overlayResizeAnchorBottom = y + winBounds.height
}

// Helper: Show overlay on the current Space (macOS) without switching Spaces.
// Every way of opening Don ends here, so this is where Don waits while a new
// account finishes setup (the top bar hides Ask Don meanwhile). Hiding is not
// affected.
function showOverlayOnCurrentSpace(opts = {}) {
  if (isOnboardingHeld()) return;
  const { noFocus = false, returnFocusToMainOnClose } = opts;
  try {
    if (returnFocusToMainOnClose !== undefined) {
      returnFocusToMainOnOverlayClose = returnFocusToMainOnClose;
    } else {
      returnFocusToMainOnOverlayClose = !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
    }
    if (!overlayWindow || overlayWindow.isDestroyed()) {
      createOverlayWindow();
    }
    if (!overlayWindow) return;
    positionOverlayWindow();
    if (process.platform === 'darwin') {
      // First half of the Space workaround from 5a54fc6; hideOverlayWindow()
      // reverts it. Without this, show() pulls macOS back to the Space the panel
      // was last on instead of revealing it on the current one.
      // skipTransformProcessType: by default Electron flips the app to a UI
      // element and back, which briefly hides every window and the Dock icon,
      // so the main window vanished whenever Don popped up or closed.
      try { overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true }); } catch (e) {}
      try { 
        if (noFocus) {
          overlayWindow.showInactive();
        } else {
          overlayWindow.show();
          overlayWindow.focus();
        }
      } catch (e) {}
    } else {
      try { 
        if (noFocus) {
          overlayWindow.showInactive();
        } else {
          overlayWindow.show();
          overlayWindow.focus();
        }
      } catch (e) {}
    }
  } catch (e) {}
}

function sendOverlayState() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  try {
    overlayWindow.webContents.send('overlay:state', {
      isPaused: stateManager?.isPaused() ?? false,
      hasPermission: stateManager?.hasScreenCapturePermission() ?? false,
      isAuthenticated: stateManager?.isAuthenticated() ?? false
    })
  } catch (e) {}
}

// Presents the main window and ensures it's visible in dock/taskbar.
function presentMainWindow() {
  // Show the main window centered and focused on all platforms
  try { mainWindow.center(); } catch (e) {}
  
  // Explicitly ensure dock/taskbar visibility BEFORE showing
  // This redundancy fixes cases where the 'show' event might not fire if already visible
  if (process.platform === 'darwin') {
    try { app.dock.show(); } catch (e) {}
  } else {
    try { mainWindow.setSkipTaskbar(false); } catch (e) {}
  }

  restoreShowAndFocusMainWindow();
}

function maybeShowStartupWindowForUnauthenticated() {
  if (!startupMainWindowReady) return;
  if (!startupAuthCheckResolved) return;

  if (startupIsAuthenticated !== true) {
    if (startupUnauthedWindowShown) return;
    startupUnauthedWindowShown = true;
    presentMainWindow();
    return;
  }

  if (startupPermissionWindowShown) return;

  const inputDataSettings = getInputDataSettings();
  const noScreenSetting = inputDataSettings?.screen === false;
  const noWindowSetting = inputDataSettings?.windows === false;
  const noScreenPermission = !(stateManager?.hasScreenCapturePermission() ?? false);
  const noWindowPermission = !(stateManager?.hasWindowsPermission() ?? false);
  const shouldShowForPermissionState = (noScreenSetting || noScreenPermission) && (noWindowSetting && noWindowPermission);

  if (!shouldShowForPermissionState) return;

  startupPermissionWindowShown = true;
  presentMainWindow();
}

async function consumePendingPermissionPostRestartFocusMarker() {
  try {
    const { default: Store } = await import('electron-store')
    const store = new Store({ name: 'donethat-config' })
    const marker = store.get(PENDING_PERMISSION_POST_RESTART_FOCUS_KEY)
    if (!marker || typeof marker !== 'object') {
      return false
    }

    const createdAt = Number(marker.createdAt)
    const ageMs = Number.isFinite(createdAt) ? Date.now() - createdAt : Number.POSITIVE_INFINITY
    if (ageMs < 0 || ageMs > PENDING_PERMISSION_POST_RESTART_FOCUS_TTL_MS) {
      try { store.delete(PENDING_PERMISSION_POST_RESTART_FOCUS_KEY) } catch (_) {}
      log.info('Ignoring stale post-restart focus marker', { ageMs })
      return false
    }

    try { store.delete(PENDING_PERMISSION_POST_RESTART_FOCUS_KEY) } catch (_) {}
    log.info('Consuming post-restart focus marker', { reason: marker.reason || 'unknown', ageMs })
    return true
  } catch (error) {
    log.warn('Failed to consume post-restart focus marker:', error?.message || error)
    return false
  }
}

// Modify the window-all-closed handler to respect system quit
app.on('window-all-closed', (event) => {
  // Only prevent default if we're not in the quit process
  if (!app.isQuitting) {
    event.preventDefault();
  }
  // Otherwise let the app quit normally
});

// Unregister shortcuts on quit
app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch (e) {}
  stopLinuxScreenshotCommandForQuit();
});

// Update focus handler to clear fallback idle flags.
app.on('browser-window-focus', async () => {
  // Fallback: clear lock/suspend flags when user can focus our app
  // If they can interact with our window, the system is definitely not locked/suspended
  // This catches cases where powerMonitor unlock/resume events don't fire
  stateManager?.clearSystemIdleFlags();

  // Re-evaluate recording state after clearing idle flags.
  checkAndAdjustRecording('focus');
});

////// INPUT DATA ////

function startRecording() {
  if (!stateManager?.isAuthenticated()) {
    return;
  }
  
  if (!stateManager?.hasValidAccess()) {
    return;
  }

  // Resume clicked while setup is unfinished: the user's resume still ends
  // their pause, but nothing is captured until the hold is released.
  if (stateManager?.isOnboardingHoldActive?.() === true) {
    if (stateManager.isPaused()) stateManager.recordingStarted(mainWindow);
    checkAndAdjustRecording('resume-during-onboarding-hold');
    try { mainWindow?.webContents.send('pauseStateChanged', true, { cause: 'onboarding-hold' }); } catch (_) {}
    return;
  }

  startCaptureInterval(); // Call without token

  stateManager?.recordingStarted(mainWindow);
  
  updateTrayIcon(true) // Show recording state
  refreshMenus(); // Update menu when recording starts
  sendOverlayState();

  if (mainWindow) {
    mainWindow.webContents.send('pauseStateChanged', false)
    mainWindow.webContents.send('analytics-event', { 
      eventName: 'recording_state_changed',
      eventParams: { status: 'started' } 
    })
  }
}

// Stops the interval and updates the icon
function stopRecording() {
  // Stop the capture interval and all captures
  stopCaptureInterval();

  // Don't need to call recordingStopped in state as
  // This is either handled by pause (already in state)
  // or by permissions (already in state)

  updateTrayIcon(false) // Update icon to non-recording state
  refreshMenus(); // Update menu when recording stops
  sendOverlayState();
  
  // Send state updates
  if (mainWindow) {
    // Always emit pauseStateChanged, include cause to let renderer decide UI
    let cause = 'other';
    try {
      const isSystemIdle = stateManager?.isSystemIdle() ?? false;
      if (isSystemIdle) cause = 'system-idle';
      else if (stateManager?.isPaused && stateManager.isPaused()) cause = 'paused-state';
      else if (stateManager?.isOnboardingHoldActive?.() === true) cause = 'onboarding-hold';
    } catch (e) {}
    try { mainWindow.webContents.send('pauseStateChanged', true, { cause }); } catch (e) {}
    mainWindow.webContents.send('analytics-event', { 
      eventName: 'recording_state_changed',
      eventParams: { status: 'stopped' } 
    })
  }
}

// Sticky-state machinery for the screen-capture permission cache.
//
// macOS's desktopCapturer probe can transiently return empty/timeouts for
// reasons unrelated to permission (ScreenCaptureKit cold-start, post-wake,
// secure-desktop races). Treating a single negative probe as "permission lost"
// caused random pauses with a misleading "no permission" tray tooltip.
//
// We now treat the cached state as sticky toward "granted":
//   * A positive result always promotes false → true immediately.
//   * Demoting true → false requires either (a) macOS TCC saying denied/restricted,
//     or (b) several consecutive non-macOS denied probes.
let consecutiveDeniedScreenProbes = 0;
const SCREEN_DENY_CONFIRMATION_THRESHOLD = 3;
const HEARTBEAT_PERMISSION_SAMPLE_RATE = 0.1;
let heartbeatPermissionSampleInFlight = false;

function broadcastScreenPermissionChange(hasPermission, source) {
  if (!mainWindow || mainWindow.isDestroyed?.()) return;
  try {
    mainWindow.webContents.send('screenCapturePermission', {
      hasPermission: !!hasPermission,
      source: source || 'reconcile'
    });
  } catch (_) {}
}

// Reconcile the cached screen-permission state from the macOS TCC database.
// This is synchronous (TCC read), cheap, and authoritative — call it before any
// code reads stateManager.hasScreenCapturePermission() to self-heal stale flips
// caused by transient desktopCapturer flakes.
// Returns true if state was changed, false otherwise.
function reconcileScreenPermissionFromTCC(source = 'reconcile') {
  if (process.platform !== 'darwin') return false;
  if (!stateManager) return false;
  const tccStatus = getMacScreenAccessStatus();
  if (tccStatus !== 'granted' && tccStatus !== 'denied' && tccStatus !== 'restricted') {
    return false;
  }
  const tccGranted = tccStatus === 'granted';
  const cachedGranted = stateManager.hasScreenCapturePermission();
  if (tccGranted === cachedGranted) return false;

  log.info('[screen-permission] TCC reconciliation overriding cached state', {
    source,
    tccStatus,
    cachedGranted
  });
  try { recordSignal('screen_permission_tcc_reconcile', { source, tccStatus, cachedGranted: cachedGranted ? '1' : '0' }); } catch (_) {}

  stateManager.updateScreenCapturePermission(tccGranted);
  consecutiveDeniedScreenProbes = tccGranted ? 0 : SCREEN_DENY_CONFIRMATION_THRESHOLD;
  broadcastScreenPermissionChange(tccGranted, `tcc-${source}`);
  return true;
}

// When cached permission is still denied after TCC reconcile, occasionally run a
// full desktopCapturer probe on the state-validation heartbeat (~1 in 10 ticks).
// Skips when macOS TCC definitively says denied/restricted (probe cannot help).
function maybeScheduleHeartbeatPermissionSample(source) {
  if (source !== 'state-validation') return;
  if (stateManager?.hasScreenCapturePermission()) return;
  if (heartbeatPermissionSampleInFlight) return;

  if (process.platform === 'darwin') {
    const tccStatus = getMacScreenAccessStatus();
    if (tccStatus === 'denied' || tccStatus === 'restricted') return;
    // The probe can raise the Screen Recording prompt; while a new account is
    // held, the setup flow raises it itself. That includes the steps after the
    // privacy step, where recording already runs: the sources step asks next.
    if (isOnboardingHeld()) return;
    if (stateManager?.wasOnboardingHeldThisSession?.() === true) return;
  }

  if (Math.random() >= HEARTBEAT_PERMISSION_SAMPLE_RATE) return;

  heartbeatPermissionSampleInFlight = true;
  try { recordSignal('screen_permission_heartbeat_sample', { scheduled: '1' }); } catch (_) {}

  checkScreenCapturePermission('heartbeat-sample')
    .catch((error) => {
      log.warn('[screen-permission] Heartbeat sample probe failed:', error?.message || error);
    })
    .finally(() => {
      heartbeatPermissionSampleInFlight = false;
      try { checkAndAdjustRecording('heartbeat-sample'); } catch (_) {}
    });
}

// Function to check screen capture permission
async function checkScreenCapturePermission(source = 'runtime', probeOptions = {}) {
  // Always reconcile from TCC first on macOS — this is the authoritative state.
  reconcileScreenPermissionFromTCC(`pre-${source}`);

  const hasPermission = await moduleCheckPermission(source, probeOptions);

  // If permission check was skipped (returned undefined), use cached state
  if (hasPermission === undefined) {
    return stateManager?.hasScreenCapturePermission() ?? false;
  }

  if (stateManager) {
    const previouslyGranted = stateManager.hasScreenCapturePermission();

    if (hasPermission === true) {
      // Positive result: always promote, reset deny counter.
      consecutiveDeniedScreenProbes = 0;
      if (!previouslyGranted) {
        stateManager.updateScreenCapturePermission(true);
        broadcastScreenPermissionChange(true, source);
      }
    } else {
      // hasPermission === false
      consecutiveDeniedScreenProbes += 1;

      if (process.platform === 'darwin') {
        // On macOS the probe (post-TCC change) only returns false when:
        // 1) TCC explicitly says denied/restricted (definitive), or
        // 2) TCC is not-determined and the active probe came back empty (rare).
        const tccStatus = getMacScreenAccessStatus();
        if (tccStatus === 'denied' || tccStatus === 'restricted') {
          if (previouslyGranted) {
            stateManager.updateScreenCapturePermission(false);
            broadcastScreenPermissionChange(false, source);
          }
        } else if (tccStatus === 'granted') {
          // Probe disagrees with TCC — trust TCC, ignore the false negative.
          log.warn('[screen-permission] Probe returned denied but TCC reports granted; trusting TCC', {
            source,
            consecutiveDeniedScreenProbes
          });
          consecutiveDeniedScreenProbes = 0;
          if (!previouslyGranted) {
            stateManager.updateScreenCapturePermission(true);
            broadcastScreenPermissionChange(true, source);
          }
        } else if (!previouslyGranted) {
          // Already denied and probe agrees — no change.
        } else if (consecutiveDeniedScreenProbes >= SCREEN_DENY_CONFIRMATION_THRESHOLD) {
          stateManager.updateScreenCapturePermission(false);
          broadcastScreenPermissionChange(false, source);
        } else {
          log.warn('[screen-permission] Ignoring transient probe denial (waiting for confirmation)', {
            source,
            consecutiveDeniedScreenProbes
          });
        }
      } else if (!previouslyGranted) {
        // Non-macOS: agrees with cached state.
      } else if (consecutiveDeniedScreenProbes >= SCREEN_DENY_CONFIRMATION_THRESHOLD) {
        stateManager.updateScreenCapturePermission(false);
        broadcastScreenPermissionChange(false, source);
      } else {
        log.warn('[screen-permission] Ignoring transient probe denial (waiting for confirmation)', {
          source,
          consecutiveDeniedScreenProbes
        });
      }
    }
  } else {
    log.warn('State manager not initialized, cannot update screen capture permission');
  }

  // Update application menu when permission changes
  refreshMenus();
  sendOverlayState();

  return stateManager?.hasScreenCapturePermission() ?? hasPermission;
}

// Also update the explicit permission check handler
ipcMain.on('checkScreenCapturePermission', async () => {
  await checkScreenCapturePermission('explicit-check');

  if (mainWindow) {
    // Send permission status from state manager
    mainWindow.webContents.send('screenCapturePermission', {
      hasPermission: stateManager?.hasScreenCapturePermission(),
      source: 'explicit-check'
    });
  }
  maybeShowStartupWindowForUnauthenticated();
});

/**
 * Handles authentication errors reported by the capture module
 * @param {Object} result - Authentication error object
 * @param {boolean} [result.authError] - True if there was a general authentication error
 * @param {boolean} [result.tokenExpired] - True if the authentication token has expired
 */
function handleCaptureAuthErrors(result) {
  // Handle auth error
  if (result && result.authError) {
    // This will be treated as non-critical and will trigger a retry
    // Because triggered in capture.js when there is no token
    // If creating token is the issue, then another error will be triggered
    // and that will be treated as critical and will logout
    if (mainWindow) {
      mainWindow.webContents.send('auth-error', {
        code: 'auth/capture-auth-error',
        message: 'Authentication error during capture'
      });
    }
  }
  
  // Handle token expired error
  if (result && result.tokenExpired) {
    // Request token refresh from renderer process
    if (mainWindow) {
      mainWindow.webContents.send('refresh-token');
    }
  }
}

ipcMain.on('initialAuthCheck', (event, isAuthenticated) => {
  startupAuthCheckResolved = true;
  startupIsAuthenticated = !!isAuthenticated;
  maybeShowStartupWindowForUnauthenticated();
  refreshMenus(); // Update menu after auth check
});

// Add this function before app.whenReady()
function scheduleDailyAuthCheck() {
  // Calculate time until 10 AM today or tomorrow
  const now = new Date();
  const checkTime = new Date(now);
  checkTime.setHours(10, 0, 0, 0);
  
  if (now > checkTime) {
    // If it's past 10 AM, schedule for tomorrow
    checkTime.setDate(checkTime.getDate() + 1);
  }
  
  const timeUntilCheck = checkTime.getTime() - now.getTime();
  
  // Schedule the check
  setTimeout(() => {
    // Check if user is not authenticated
    if (!stateManager?.isAuthenticated()) {
      try {
        if (mainWindow) {
          mainWindow.webContents.send('request-notification', {
            id: 'not-logged-in',
            title: 'DoneThat Not Logged In',
            message: 'You are not logged in. Please log in to continue tracking your work.',
            sticky: true
          });
        }
      } catch (e) {}
    }
    
    // Schedule next check
    scheduleDailyAuthCheck();
  }, timeUntilCheck);
}
