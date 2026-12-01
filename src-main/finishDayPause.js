// Finish day pauses recording while the summary is drafted and reviewed: the
// draft's period ends at the last capture when it was generated, so captures
// taken during the review would fall outside it and start a second summary for
// the same day. When the review ends without a submit (cancel, close, nothing
// to summarize, an error, the app or the dashboard restarting), the pause is
// undone, but only if it is still the one Finish day set. Signing out drops it
// without undoing it.

const PAUSE_REASON_PAUSE_TODAY = 'pause-today';

// hold: what Finish day recorded when it paused, or null. Any other change to
// the pause (the user pausing or resuming, work hours) drops the hold.
function canRestoreFinishDayPause({ hold, paused, reason }) {
  if (!hold) return false;
  if (!paused) return false;
  return reason === PAUSE_REASON_PAUSE_TODAY;
}

module.exports = { canRestoreFinishDayPause, PAUSE_REASON_PAUSE_TODAY };
