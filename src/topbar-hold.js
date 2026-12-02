/**
 * Top bar while a new account finishes setup in the web app (the onboarding
 * hold, src-main/onboardingHold.js): nothing records yet, so the recording
 * control, Finish Day and Ask Don are hidden. They come back as soon as the hold
 * ends for any reason. Anything but an explicit hold for a signed-in user shows
 * them, so an account that is not held never loses them.
 */

const TOPBAR_HOLD_CONTROLS = ['recordingControl', 'finishDay', 'askDon'];

/**
 * @param {{held?: unknown, signedIn?: unknown}} input
 * @returns {{recordingControl: boolean, finishDay: boolean, askDon: boolean}} true = visible
 */
function topbarHoldVisibility(input = {}) {
  const hide = input.held === true && input.signedIn === true;
  const visibility = {};
  for (const control of TOPBAR_HOLD_CONTROLS) visibility[control] = !hide;
  return visibility;
}

module.exports = { topbarHoldVisibility, TOPBAR_HOLD_CONTROLS };
