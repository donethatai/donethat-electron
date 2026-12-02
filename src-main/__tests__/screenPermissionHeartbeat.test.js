/**
 * The state-validation heartbeat's background screen-permission probe. During
 * the onboarding hold it waits on macOS (the setup flow raises the Screen
 * Recording prompt itself); for every account that is not held, and on every
 * other platform, the decision must be exactly what it was before the hold.
 */

const fs = require('fs');
const path = require('path');
const {
  shouldSampleScreenPermissionOnHeartbeat,
  HEARTBEAT_PERMISSION_SAMPLE_RATE
} = require('../screenPermissionHeartbeat');

const ROOT = path.join(__dirname, '..', '..');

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

function decide(input, held) {
  const tccReads = [];
  const result = shouldSampleScreenPermissionOnHeartbeat({
    source: input.source,
    platform: input.platform,
    hasPermission: input.hasPermission,
    inFlight: input.inFlight,
    readTccStatus: () => { tccReads.push(1); return input.tccStatus; },
    isOnboardingHoldActive: () => held,
    random: () => input.randomValue
  });
  return { result, tccReads: tccReads.length };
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
});

describe('heartbeat probe wiring', () => {
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const mainState = fs.readFileSync(path.join(ROOT, 'src-main', 'main-state.js'), 'utf8');

  test('its only caller is checkAndAdjustRecording, right after the TCC reconcile', () => {
    const calls = [...main.matchAll(/maybeScheduleHeartbeatPermissionSample\(/g)];
    // The definition and one call.
    expect(calls).toHaveLength(2);
    expect(main).toMatch(/function checkAndAdjustRecording\(source = 'unknown'\) \{\s*(\/\/[^\n]*\n\s*)*reconcileScreenPermissionFromTCC\(source\);\s*maybeScheduleHeartbeatPermissionSample\(source\);/);
  });

  test('only the state-validation heartbeat passes the source that can probe', () => {
    const fromMain = [...main.matchAll(/checkAndAdjustRecording\('state-validation'\)/g)];
    const fromState = [...mainState.matchAll(/checkAndAdjustRecording\('state-validation'\)/g)];
    expect(fromMain).toHaveLength(0);
    expect(fromState).toHaveLength(1);
  });

  test('main.js passes the real hold and macOS TCC read to the decision', () => {
    expect(main).toContain('readTccStatus: getMacScreenAccessStatus');
    expect(main).toContain("isOnboardingHoldActive: () => stateManager?.isOnboardingHoldActive?.() === true");
  });

  test('every way the hold ends re-checks recording, which reconciles macOS TCC first', () => {
    // syncOnboardingHold adjusts recording when the hold turns off (snapshot, expiry,
    // account token); start-recording adjusts in main.js; logout adjusts in its handler.
    expect(mainState).toMatch(/if \(adjust && checkAndAdjustRecording\) checkAndAdjustRecording\(source\);/);
    expect(main).toMatch(/stateManager\.releaseOnboardingHold\(\);\s*checkAndAdjustRecording\('onboarding-start'\);/);
    expect(mainState).toMatch(/resetSessionState\(\);[\s\S]{0,120}checkAndAdjustRecording\('logout'\)/);
  });
});
