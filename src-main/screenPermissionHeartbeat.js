/**
 * Whether a state-validation tick runs a background screen-permission probe.
 *
 * While the cached screen permission is false, about one tick in ten runs a
 * full desktopCapturer probe to notice a grant made outside the app. On macOS,
 * when the Screen Recording grant reads as anything but denied/restricted, that
 * probe can raise the system prompt. During the onboarding hold the setup flow's
 * sources step raises it on purpose, so the background probe waits on macOS
 * until the hold ends. Nothing else differs: for an account that is not held,
 * and on every other platform, the decision is the one it always was.
 */

const HEARTBEAT_PERMISSION_SAMPLE_RATE = 0.1;

/**
 * @param {object} input
 * @param {string} input.source                 checkAndAdjustRecording source
 * @param {string} input.platform               process.platform
 * @param {boolean} input.hasPermission         cached screen permission
 * @param {boolean} input.inFlight              a heartbeat probe is still running
 * @param {() => string|null} input.readTccStatus  macOS TCC read (only called on macOS)
 * @param {() => boolean} input.isOnboardingHoldActive
 * @param {() => number} [input.random]
 * @returns {boolean}
 */
function shouldSampleScreenPermissionOnHeartbeat({
  source,
  platform,
  hasPermission,
  inFlight,
  readTccStatus,
  isOnboardingHoldActive,
  random = Math.random
}) {
  if (source !== 'state-validation') return false;
  if (hasPermission) return false;
  if (inFlight) return false;

  if (platform === 'darwin') {
    const tccStatus = readTccStatus();
    if (tccStatus === 'denied' || tccStatus === 'restricted') return false;
    if (isOnboardingHoldActive() === true) return false;
  }

  return random() < HEARTBEAT_PERMISSION_SAMPLE_RATE;
}

module.exports = { shouldSampleScreenPermissionOnHeartbeat, HEARTBEAT_PERMISSION_SAMPLE_RATE };
