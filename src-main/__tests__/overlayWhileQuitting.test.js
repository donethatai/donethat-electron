/**
 * The page can ask for Don's window while the app quits, after the old window
 * closed. A window made then would keep the app running, so none may be made,
 * and every way of opening Don must cope with there being none.
 */

const { loadMainJs } = require('./main-js-sandbox');

function loadOverlay({ isQuitting }) {
  let hotkey = null;
  const created = [];
  const errors = [];

  class BrowserWindow {
    constructor() {
      this.visible = false;
      this.webContents = { on() {}, once() {}, send() {} };
      created.push(this);
    }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    focus() {}
    loadFile() {}
    setHasShadow() {}
    on() {}
    once() {}
  }

  const { sandbox, handlers } = loadMainJs({
    functions: ['createOverlayWindow', 'showOverlayOnCurrentSpace', 'registerGlobalShortcut'],
    ipc: ['create-overlay-if-needed', 'overlay:toggle', 'overlay:show', 'overlay:show-if-hidden']
  }, {
    app: { isQuitting },
    BrowserWindow,
    console: { log() {}, info() {}, warn() {}, error: (...args) => errors.push(args) },
    process: { platform: 'linux' },
    path: require('path'),
    __dirname,
    DEBUG: false,
    OVERLAY_COLLAPSED_HEIGHT: 100,
    overlayPositionUserSet: false,
    savedOverlayPosition: null,
    overlayDisplayMetricsListener: null,
    overlayWindow: null,
    mainWindow: null,
    returnFocusToMainOnOverlayClose: false,
    screen: {
      on() {},
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
    },
    stateManager: { isAuthenticated: () => true, hasValidAccess: () => true },
    isOnboardingHeld: () => false,
    hideOverlayWithoutFocusingMain() {},
    positionOverlayWindow() {},
    isWaylandLinuxSession: () => false,
    getHotkeyAccelerator: () => 'CmdOrCtrl+Shift+D',
    lastRegisteredAccelerator: null,
    globalShortcut: { register: (_accel, callback) => { hotkey = callback; return true; }, unregister() {} },
    log: { info() {}, warn() {}, error: (...args) => errors.push(args) }
  });
  sandbox.registerGlobalShortcut();

  return {
    sandbox,
    created,
    errors,
    entryPoints: {
      'create-overlay-if-needed': () => handlers['create-overlay-if-needed'](),
      'overlay:toggle': () => handlers['overlay:toggle'](),
      'overlay:show': () => handlers['overlay:show'](),
      'overlay:show-if-hidden': () => handlers['overlay:show-if-hidden']({}, {}),
      'the Open Don hotkey': () => hotkey()
    }
  };
}

const ENTRY_POINTS = Object.keys(loadOverlay({ isQuitting: false }).entryPoints);

describe('asking for the overlay window', () => {
  test.each(ENTRY_POINTS)('%s makes no window while the app quits', (name) => {
    const overlay = loadOverlay({ isQuitting: true });
    overlay.entryPoints[name]();
    expect(overlay.created).toHaveLength(0);
    expect(overlay.sandbox.overlayWindow).toBeNull();
    expect(overlay.errors).toEqual([]);
  });

  test.each(ENTRY_POINTS)('%s makes one otherwise', (name) => {
    const overlay = loadOverlay({ isQuitting: false });
    overlay.entryPoints[name]();
    expect(overlay.created).toHaveLength(1);
    expect(overlay.sandbox.overlayWindow).toBe(overlay.created[0]);
    expect(overlay.created[0].visible).toBe(name !== 'create-overlay-if-needed');
    expect(overlay.errors).toEqual([]);
  });
});
