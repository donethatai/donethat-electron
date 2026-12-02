/**
 * While a new account finishes setup, the top bar hides the recording control,
 * Finish Day and Ask Don. They must come back whenever the hold ends, and an
 * account that is not held must never lose them.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

// index.js is the whole host window (Firebase, DOM), so the top bar's handling
// of the hold is checked as text.
describe('top bar wiring', () => {
  const index = fs.readFileSync(path.join(ROOT, 'src', 'index.js'), 'utf8');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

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
