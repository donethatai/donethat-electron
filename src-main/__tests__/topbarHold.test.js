/**
 * While a new account finishes setup, the top bar hides the recording control,
 * Finish Day and Ask Don. They must come back whenever the hold ends, and an
 * account that is not held must never lose them.
 */

const fs = require('fs');
const path = require('path');
const { topbarHoldVisibility, TOPBAR_HOLD_CONTROLS } = require('../../src/topbar-hold');

const ROOT = path.join(__dirname, '..', '..');
const ALL_VISIBLE = { recordingControl: true, finishDay: true, askDon: true };
const ALL_HIDDEN = { recordingControl: false, finishDay: false, askDon: false };

describe('top bar during the onboarding hold', () => {
  test('held and signed in: all three are hidden', () => {
    expect(topbarHoldVisibility({ held: true, signedIn: true })).toEqual(ALL_HIDDEN);
  });

  test.each([
    ['not held', { held: false, signedIn: true }],
    ['signed out (logout ends the hold)', { held: true, signedIn: false }],
    ['hold state unknown', { signedIn: true }],
    ['a non-boolean hold', { held: 'true', signedIn: true }],
    ['no input', undefined]
  ])('%s: all three are shown', (_label, input) => {
    expect(topbarHoldVisibility(input)).toEqual(ALL_VISIBLE);
  });

  test('covers exactly the three controls', () => {
    expect(TOPBAR_HOLD_CONTROLS).toEqual(['recordingControl', 'finishDay', 'askDon']);
  });
});

describe('top bar wiring', () => {
  const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

  test('the renderer reads the hold at start, on every change, and on sign-out', () => {
    expect(index).toContain("ipcRenderer.on('onboarding:hold-state'");
    expect(index).toContain("ipcRenderer.invoke('onboarding:get-hold-state')");
    expect(index).toMatch(/onAuthStateChanged\(auth, \(user\) => \{\s*if \(!user\) onboardingHeld = false;\s*applyOnboardingHoldToTopbar\(\);/);
  });

  test('hiding closes the recording menu, showing restores the pause state', () => {
    const body = index.slice(index.indexOf('function applyOnboardingHoldToTopbar'), index.indexOf("ipcRenderer.on('onboarding:hold-state'"));
    expect(body).toContain('if (!visible.recordingControl) toggleRecordingMenu(false);');
    expect(body).toContain("ipcRenderer.invoke('getInitialPauseState')");
  });

  test('main tells the renderer whenever recording is re-checked', () => {
    expect(main).toMatch(/const isOnboardingHold = stateManager\?\.isOnboardingHoldActive\?\.\(\) === true;\s*notifyOnboardingHoldState\(isOnboardingHold\);/);
  });

  test('tray, app menu and the Open Don hotkey follow the hold', () => {
    expect((main.match(/const manualPauseAllowed = \(stateManager\?\.isManualPauseAllowed \? stateManager\.isManualPauseAllowed\(\) : true\) && !onboardingHeld;/g) || []).length).toBe(2);
    expect(main).toContain('enabled: isLoggedIn && hasValidAccess && !onboardingHeld,');
    const hotkey = main.slice(main.indexOf('function registerGlobalShortcut'), main.indexOf('function registerLogTimeGlobalShortcut'));
    expect(hotkey).toContain('if (isOnboardingHeld()) {');
  });
});
