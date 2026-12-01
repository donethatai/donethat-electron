// Finish day pauses recording while the summary is drafted and reviewed, so
// the summary covers everything up to the moment it is submitted. Only a
// submitted summary keeps the pause; every other way out undoes it. Pure so it
// can be unit tested.

const FINISH_DAY_OUTCOMES = Object.freeze({
  SUBMITTED: 'submitted',
  CANCELLED: 'cancelled',
  EMPTY: 'empty',
  ERROR: 'error'
});

// A pause that was already there (set by the user, or by work hours) is left
// alone: Finish day only pauses when recording is running.
function shouldPauseForFinishDay({ rendererPaused }) {
  return rendererPaused === false;
}

function shouldRestoreAfterFinishDay({ pausedForFinishDay, outcome }) {
  if (pausedForFinishDay !== true) return false;
  return outcome !== FINISH_DAY_OUTCOMES.SUBMITTED;
}

module.exports = {
  FINISH_DAY_OUTCOMES,
  shouldPauseForFinishDay,
  shouldRestoreAfterFinishDay
};
