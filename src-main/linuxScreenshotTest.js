/**
 * The setup flow's "Test screen capture" on Linux ("desktop:linux-screenshot-test").
 *
 * The web page that asks only learns a fixed category, never the command's
 * error text (it holds the full command line and local paths); the detail stays
 * in the local log. Runs never overlap, and a request within a few seconds of
 * the last run gets that run's answer instead of starting another.
 */

const SCREENSHOT_TEST_COOLDOWN_MS = 5000;
const SCREENSHOT_TEST_ERRORS = ['command-not-found', 'timeout', 'no-screenshot', 'not-linux', 'failed'];

/**
 * @param {Error & {exitCode?: number, timedOut?: boolean, code?: string}} error
 * @returns {string} one of SCREENSHOT_TEST_ERRORS
 */
function categorizeScreenshotTestError(error) {
  if (!error) return 'failed';
  if (error.timedOut === true) return 'timeout';
  // /bin/sh exits 127 when it cannot find the command.
  if (error.exitCode === 127 || error.code === 'ENOENT') return 'command-not-found';
  return 'failed';
}

/**
 * @param {object} deps
 * @param {() => Promise<{success: boolean, error?: string}>} deps.run  one test run
 * @param {() => number} [deps.now]
 * @param {number} [deps.cooldownMs]
 * @returns {() => Promise<{success: boolean, error?: string}>}
 */
function createScreenshotTestGate({ run, now = Date.now, cooldownMs = SCREENSHOT_TEST_COOLDOWN_MS }) {
  let inFlight = null;
  let lastStartedAt = 0;
  let lastResult = null;

  return function testOnce() {
    if (inFlight) return inFlight;
    if (lastResult && now() - lastStartedAt < cooldownMs) return Promise.resolve(lastResult);

    lastStartedAt = now();
    inFlight = Promise.resolve()
      .then(run)
      .catch(() => ({ success: false, error: 'failed' }))
      .then((result) => {
        lastResult = result;
        inFlight = null;
        return result;
      });
    return inFlight;
  };
}

module.exports = {
  categorizeScreenshotTestError,
  createScreenshotTestGate,
  SCREENSHOT_TEST_COOLDOWN_MS,
  SCREENSHOT_TEST_ERRORS
};
