/**
 * Runs one capture cycle right away instead of waiting for the first tick.
 *
 * Recording normally waits a minute before its first cycle. Finishing setup in
 * the web app should show a capture straight away, so it asks for one now. The
 * guard here is what keeps that from ever producing two cycles at once or a
 * burst of cycles from repeated clicks.
 */

const CAPTURE_NOW_COOLDOWN_MS = 30 * 1000;

/**
 * @param {object} deps
 * @param {() => boolean} deps.isCapturing     recording is on (interval set)
 * @param {() => boolean} deps.isCycleInFlight a cycle is running right now
 * @param {() => Promise<unknown>} deps.runCycle starts one cycle
 * @param {() => void} deps.cancelInitialDelay drops the pending first-cycle timer
 *   and restarts the repeating interval from now
 * @param {() => number} [deps.now]
 */
function createCaptureNow({ isCapturing, isCycleInFlight, runCycle, cancelInitialDelay, now = Date.now }) {
  let lastStartedAt = 0;

  return function captureNow() {
    if (!isCapturing()) return { started: false, reason: 'not-recording' };
    if (isCycleInFlight()) return { started: false, reason: 'cycle-in-flight' };
    const at = now();
    if (lastStartedAt > 0 && at - lastStartedAt < CAPTURE_NOW_COOLDOWN_MS) {
      return { started: false, reason: 'cooldown' };
    }

    lastStartedAt = at;
    cancelInitialDelay();
    // Called synchronously: the cycle claims its in-flight guard before its
    // first await, so a second call right after this one already sees it.
    Promise.resolve(runCycle()).catch(() => {});
    return { started: true };
  };
}

module.exports = { createCaptureNow, CAPTURE_NOW_COOLDOWN_MS };
