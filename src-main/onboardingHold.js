/**
 * Onboarding hold: a new account's recording waits until setup is finished.
 *
 * The server reports `settings.onboarding.holdRecording` in every settings
 * snapshot. Only `true` holds. Absent, false, malformed, or not loaded yet all
 * mean "record as usual", so an account the server never marked, or a build of
 * the backend that predates the flag, can never be held.
 *
 * "Start recording" in the web app releases the hold locally before the server
 * has written that setup finished. A snapshot asked for before that click (still
 * in flight when it was made) must not undo it; a snapshot asked for after it
 * that still says true does, since the server is the source of truth.
 *
 * The hold is separate from pause: nothing here reads or writes pause state.
 */

function createOnboardingHold({ now = Date.now } = {}) {
  let held = false;
  let releasedAt = 0;
  let latestReleaseSnapshotAt = 0;
  let accountUid = null;

  function reset() {
    held = false;
    releasedAt = 0;
    latestReleaseSnapshotAt = 0;
    accountUid = null;
  }

  /**
   * @param {{hold?: unknown, uid?: unknown, requestedAt?: unknown}} snapshot
   *   `requestedAt`: when the renderer asked for these settings (Date.now()).
   * @returns {boolean} whether the hold is active afterwards
   */
  function applySnapshot(snapshot) {
    const hold = snapshot && snapshot.hold === true;
    const uid = snapshot && typeof snapshot.uid === 'string' && snapshot.uid ? snapshot.uid : null;
    const requestedAt = snapshot && Number.isFinite(snapshot.requestedAt) ? snapshot.requestedAt : null;

    // Another account's release or snapshot timing says nothing about this one.
    if (uid && accountUid && uid !== accountUid) reset();
    if (uid) accountUid = uid;

    if (!hold) {
      held = false;
      if (requestedAt !== null && requestedAt > latestReleaseSnapshotAt) {
        latestReleaseSnapshotAt = requestedAt;
      }
      return held;
    }

    // A true that was requested before a newer release (local or a snapshot
    // saying false) is stale. Without a timestamp it cannot be ordered, so it is
    // only trusted while nothing has released the hold.
    const lastReleaseAt = Math.max(releasedAt, latestReleaseSnapshotAt);
    if (lastReleaseAt > 0 && (requestedAt === null || requestedAt < lastReleaseAt)) {
      return held;
    }

    held = true;
    return held;
  }

  function release() {
    held = false;
    releasedAt = now();
  }

  function isActive() {
    return held === true;
  }

  return { applySnapshot, release, reset, isActive };
}

module.exports = { createOnboardingHold };
