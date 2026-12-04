/**
 * The state-validation heartbeat's background screen-permission probe. During
 * the onboarding hold it waits on macOS (the setup flow raises the Screen
 * Recording prompt itself); for every account that is not held, and on every
 * other platform, the decision must be exactly what it was before the hold.
 */

const fs = require('fs');
const path = require('path');
const { loadMainJs } = require('./main-js-sandbox');

const ROOT = path.join(__dirname, '..', '..');
const HEARTBEAT_PERMISSION_SAMPLE_RATE = 0.1;

// The decision as main.js made it before the hold existed.
function previousDecision({ source, platform, hasPermission, inFlight, tccStatus, randomValue }) {
  if (source !== 'state-validation') return false;
  if (hasPermission) return false;
  if (inFlight) return false;
  if (platform === 'darwin') {
    if (tccStatus === 'denied' || tccStatus === 'restricted') return false;
  }
  if (randomValue >= HEARTBEAT_PERMISSION_SAMPLE_RATE) return false;
  return true;
}

const SOURCES = ['state-validation', 'login', 'heartbeat-sample', 'onboarding-hold', 'onboarding-start'];
const PLATFORMS = ['darwin', 'win32', 'linux'];
const TCC = ['granted', 'denied', 'restricted', 'not-determined', 'unknown', null];
const RANDOM = [0, 0.05, 0.0999, 0.1, 0.5, 0.99];

function* matrix() {
  for (const source of SOURCES) {
    for (const platform of PLATFORMS) {
      for (const hasPermission of [true, false]) {
        for (const inFlight of [true, false]) {
          for (const tccStatus of TCC) {
            for (const randomValue of RANDOM) {
              yield { source, platform, hasPermission, inFlight, tccStatus, randomValue };
            }
          }
        }
      }
    }
  }
}

// main.js's maybeScheduleHeartbeatPermissionSample, run with the given inputs.
// A probe that starts calls checkScreenCapturePermission('heartbeat-sample').
const { sandbox } = loadMainJs({
  functions: ['isOnboardingHeld', 'maybeScheduleHeartbeatPermissionSample']
}, {
  HEARTBEAT_PERMISSION_SAMPLE_RATE,
  recordSignal: () => {},
  log: { warn: () => {} }
});

function decide(input, held, { setupThisSession = false } = {}) {
  let tccReads = 0;
  const probes = [];
  Object.assign(sandbox, {
    stateManager: {
      hasScreenCapturePermission: () => input.hasPermission,
      isOnboardingHoldActive: () => held,
      wasOnboardingHeldThisSession: () => setupThisSession
    },
    heartbeatPermissionSampleInFlight: input.inFlight,
    process: { platform: input.platform },
    getMacScreenAccessStatus: () => { tccReads += 1; return input.tccStatus; },
    Math: Object.assign(Object.create(Math), { random: () => input.randomValue }),
    checkScreenCapturePermission: (source) => { probes.push(source); return new Promise(() => {}); }
  });
  sandbox.maybeScheduleHeartbeatPermissionSample(input.source);
  return { result: probes.length === 1, tccReads };
}

describe('heartbeat screen-permission probe', () => {
  test('unchanged for every account that is not held, on every platform and input', () => {
    let cases = 0;
    for (const input of matrix()) {
      expect(decide(input, false).result).toBe(previousDecision(input));
      cases += 1;
    }
    expect(cases).toBeGreaterThan(2000);
  });

  test('TCC is still read only on macOS, and only when the earlier checks pass', () => {
    for (const input of matrix()) {
      const { tccReads } = decide(input, false);
      const reaches = input.source === 'state-validation' && !input.hasPermission && !input.inFlight;
      expect(tccReads).toBe(input.platform === 'darwin' && reaches ? 1 : 0);
    }
  });

  test('held on macOS: never probes, whatever the dice say', () => {
    for (const input of matrix()) {
      if (input.platform !== 'darwin') continue;
      expect(decide(input, true).result).toBe(false);
    }
  });

  test('held on Windows and Linux: unchanged (no prompt there to avoid)', () => {
    for (const input of matrix()) {
      if (input.platform === 'darwin') continue;
      expect(decide(input, true).result).toBe(previousDecision(input));
    }
  });

  test('the first state-validation tick after the hold ends can probe again', () => {
    const tick = { source: 'state-validation', platform: 'darwin', hasPermission: false, inFlight: false, tccStatus: 'not-determined', randomValue: 0.01 };
    expect(decide(tick, true).result).toBe(false);
    expect(decide(tick, false).result).toBe(true);
  });

  test('on macOS, once setup ran here this session, it still leaves the prompt to the setup flow', () => {
    // Recording starts at the privacy step; the sources step after it asks for the permission.
    const tick = { source: 'state-validation', platform: 'darwin', hasPermission: false, inFlight: false, tccStatus: 'not-determined', randomValue: 0.01 };
    expect(decide(tick, false, { setupThisSession: true }).result).toBe(false);
    expect(decide({ ...tick, platform: 'win32' }, false, { setupThisSession: true }).result).toBe(true);
  });
});

describe('heartbeat probe wiring', () => {
  test('checkAndAdjustRecording runs the probe check with its own source, after the TCC reconcile', () => {
    const calls = [];
    const { sandbox: recording } = loadMainJs({ functions: ['checkAndAdjustRecording'] }, {
      recordSignal: () => {},
      reconcileScreenPermissionFromTCC: (source) => calls.push(['reconcile', source]),
      maybeScheduleHeartbeatPermissionSample: (source) => calls.push(['probe', source]),
      stateManager: { isAuthenticated: () => true, hasValidAccess: () => true, isOnboardingHoldActive: () => false, getRecordingBlocker: () => null },
      isCapturing: () => true,
      notifyOnboardingHoldState: () => {},
      updateTrayIcon: () => {},
      sendOverlayState: () => {},
      refreshMenus: () => {},
      lastRecordingAdjustAt: 0,
      hasShownInactiveBanner: false,
      mainWindow: null
    });
    recording.checkAndAdjustRecording('state-validation');
    expect(calls).toEqual([['reconcile', 'state-validation'], ['probe', 'state-validation']]);
  });

  test('only the state-validation heartbeat passes the source that can probe', () => {
    // No caller can be checked by running it, so the source's uses are counted.
    const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
    const mainState = fs.readFileSync(path.join(ROOT, 'src-main', 'main-state.js'), 'utf8');
    expect([...main.matchAll(/checkAndAdjustRecording\('state-validation'\)/g)]).toHaveLength(0);
    expect([...mainState.matchAll(/checkAndAdjustRecording\('state-validation'\)/g)]).toHaveLength(1);
  });
});
