/**
 * While a new account finishes setup, the top bar hides the recording control,
 * Finish Day and Ask Don, the tray and app menu turn off pause/resume and Don,
 * and no way of opening Don opens it. All of it must come back whenever the
 * hold ends, and an account that is not held must never lose any of it.
 */

const fs = require('fs');
const path = require('path');
const { loadMainJs } = require('./main-js-sandbox');

const ROOT = path.join(__dirname, '..', '..');

// index.js is the whole host window (Firebase, DOM), so the top bar's handling
// of the hold is checked as text.
describe('top bar wiring', () => {
  const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');

  test('only an explicit hold for a signed-in user hides the three controls', () => {
    const body = index.slice(index.indexOf('function applyOnboardingHoldToTopbar'), index.indexOf("ipcRenderer.on('onboarding:hold-state'"));
    expect(body).toContain('const visible = !(onboardingHeld === true && !!auth.currentUser);');
    for (const control of ['recordingControl', 'finishDayBtn', 'askDonBtn']) {
      expect(body).toContain(`setTopbarControlVisible(${control}, visible);`);
    }
  });

  test('the renderer reads the hold at start, on every change, and on sign-out', () => {
    expect(index).toContain("ipcRenderer.on('onboarding:hold-state'");
    expect(index).toContain("ipcRenderer.invoke('onboarding:get-hold-state')");
    expect(index).toMatch(/onAuthStateChanged\(auth, \(user\) => \{\s*if \(!user\) onboardingHeld = false;\s*applyOnboardingHoldToTopbar\(\);/);
  });

  test('hiding closes the recording menu, showing restores the pause state', () => {
    const body = index.slice(index.indexOf('function applyOnboardingHoldToTopbar'), index.indexOf("ipcRenderer.on('onboarding:hold-state'"));
    expect(body).toContain('if (!visible) toggleRecordingMenu(false);');
    expect(body).toContain("ipcRenderer.invoke('getInitialPauseState')");
  });
});

function fakeOverlay() {
  const overlay = {
    visible: false,
    isDestroyed: () => false,
    isVisible: () => overlay.visible,
    show: () => { overlay.visible = true; },
    showInactive: () => { overlay.visible = true; },
    hide: () => { overlay.visible = false; },
    focus: () => {},
    blur: () => {},
    setVisibleOnAllWorkspaces: () => {}
  };
  return overlay;
}

// Every main.js way of opening Don, run against one fake overlay window.
function loadDon({ held, platform = 'darwin' }) {
  let hotkey = null;
  const overlay = fakeOverlay();
  const { sandbox, handlers } = loadMainJs({
    functions: [
      'isOnboardingHeld',
      'registerGlobalShortcut',
      'showOverlayOnCurrentSpace',
      'hideOverlayWithoutFocusingMain',
      'hideOverlayWindow',
      'buildAppMenuTemplate',
      'buildContextMenu',
      'notifyOnboardingHoldState'
    ],
    ipc: ['overlay:toggle', 'overlay:show', 'overlay:show-if-hidden', 'overlay:hide']
  }, {
    process: { platform },
    stateManager: {
      isAuthenticated: () => true,
      hasValidAccess: () => true,
      isPaused: () => false,
      hasScreenCapturePermission: () => true,
      isManualPauseAllowed: () => true,
      isOnboardingHoldActive: () => held
    },
    overlayWindow: overlay,
    mainWindow: { isDestroyed: () => false, isFocused: () => false, webContents: { send: () => {} } },
    createOverlayWindow: () => {},
    positionOverlayWindow: () => {},
    isWaylandLinuxSession: () => false,
    getHotkeyAccelerator: () => 'CmdOrCtrl+Shift+D',
    lastRegisteredAccelerator: null,
    globalShortcut: { register: (_accel, callback) => { hotkey = callback; return true; }, unregister: () => {} },
    log: { warn: () => {}, error: () => {} },
    Menu: { buildFromTemplate: (template) => template },
    trayIsRecording: null,
    returnFocusToMainOnOverlayClose: false,
    suppressMainFocusAfterOverlayHideUntil: 0,
    Date
  });
  sandbox.registerGlobalShortcut();
  const menuItem = (template, label) => template.find((item) => item.label === label);
  const helpMenu = () => menuItem(sandbox.buildAppMenuTemplate(), 'Help').submenu;
  const entryPoints = {
    'the Open Don hotkey': () => hotkey(),
    'overlay:toggle': () => handlers['overlay:toggle'](),
    'overlay:show': () => handlers['overlay:show'](),
    'overlay:show-if-hidden': () => handlers['overlay:show-if-hidden']({}, {}),
    'Help > Open Don': () => menuItem(helpMenu(), 'Open Don').click(),
    'tray Ask Don': () => menuItem(sandbox.buildContextMenu(), 'Ask Don').click()
  };
  return { sandbox, handlers, overlay, entryPoints, helpMenu, menuItem, setHeld: (value) => { held = value; } };
}

const ENTRY_POINTS = Object.keys(loadDon({ held: false }).entryPoints);

describe('Don while setup holds recording', () => {
  test.each(ENTRY_POINTS)('%s leaves Don closed while held', (name) => {
    const don = loadDon({ held: true });
    don.entryPoints[name]();
    expect(don.overlay.visible).toBe(false);
  });

  test.each(ENTRY_POINTS)('%s opens Don as before when not held', (name) => {
    const don = loadDon({ held: false });
    don.entryPoints[name]();
    expect(don.overlay.visible).toBe(true);
  });

  test('Don can still be closed while held', () => {
    const don = loadDon({ held: false });
    don.entryPoints['overlay:show']();
    don.setHeld(true);
    don.handlers['overlay:hide']();
    expect(don.overlay.visible).toBe(false);

    don.overlay.visible = true;
    don.entryPoints['overlay:toggle']();
    expect(don.overlay.visible).toBe(false);
  });

  test('when the hold begins, an open Don closes and the top bar is told', () => {
    const don = loadDon({ held: false });
    const sent = [];
    don.sandbox.mainWindow = { isDestroyed: () => false, webContents: { send: (...args) => sent.push(args) } };
    don.entryPoints['overlay:show']();

    don.sandbox.notifyOnboardingHoldState(true);
    expect(don.overlay.visible).toBe(false);
    expect(sent).toEqual([['onboarding:hold-state', true]]);

    don.sandbox.notifyOnboardingHoldState(false);
    expect(sent).toEqual([['onboarding:hold-state', true], ['onboarding:hold-state', false]]);
  });
});

describe('tray and app menu while setup holds recording', () => {
  const PAUSE_ITEMS = ['Pause for 5 minutes', 'Pause for 15 minutes', 'Pause for 30 minutes', 'Pause for 1 hour', 'Pause for today'];

  test.each([true, false])('held %s: pause items, Ask Don and Open Don follow the hold', (held) => {
    const don = loadDon({ held });
    const tray = don.sandbox.buildContextMenu();
    const recording = don.menuItem(don.sandbox.buildAppMenuTemplate(), 'Recording').submenu;
    for (const label of PAUSE_ITEMS) {
      expect(don.menuItem(tray, label).enabled).toBe(!held);
      expect(don.menuItem(recording, label).enabled).toBe(!held);
    }
    expect(don.menuItem(tray, 'Ask Don').enabled).toBe(!held);
    expect(don.menuItem(don.helpMenu(), 'Open Don').enabled).toBe(!held);
  });
});
