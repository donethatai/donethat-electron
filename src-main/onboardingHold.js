/**
 * Onboarding hold: a new account's recording waits until setup is finished.
 *
 * The server reports `settings.onboarding.holdRecording` in every settings
 * snapshot. Only `true` holds. Absent, false or malformed mean "record as
 * usual", so an account the server never marked, or a build of the backend
 * that predates the flag, is never held past its first snapshot.
 *
 * Not loaded yet is "pending": an account that signs in with no stored hold is
 * held until the first settings snapshot for its uid arrives, so a brand-new
 * account cannot record its own setup screens on a machine that already has
 * screen permission. Pending is never stored and lets go by itself after
 * PENDING_HOLD_MS, so being offline, a failed settings read or an old backend
 * can delay recording by that much at most. Existing accounts get their
 * snapshot within seconds of signing in.
 *
 * Releases that stick for the signed-in account until sign-out or an account
 * change, whatever later snapshots say:
 *   - "Start recording" from the web app's setup flow (`release()`), sent when
 *     the privacy step has an outcome and again at the end of the flow;
 *   - `holdRecordingUntil` (ms since epoch) passing on this machine's clock.
 * A snapshot saying false always releases. Between snapshots, a true that was
 * asked for before a newer false is stale and ignored.
 *
 * The hold is separate from pause: nothing here reads or writes pause state.
 */

// The longest an account waits for its first settings snapshot.
const PENDING_HOLD_MS = 90 * 1000;

function normalizeUntil(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function normalizeUid(value) {
  return typeof value === 'string' && value ? value : null;
}

function createOnboardingHold({ now = Date.now } = {}) {
  let held = false;
  let holdUntil = null;
  let latestReleaseSnapshotAt = 0;
  let accountUid = null;
  // The uid came from the signed-in token, so a snapshot for another uid is a
  // leftover from the previous account rather than an account change.
  let accountFromToken = false;
  // Local release or expiry: no snapshot holds this account again this session.
  let releasedFor = null; // null | 'start-recording' | 'expired'
  // Held at some point this session: setup is (or was) in progress here.
  let heldThisSession = false;
  // Finishing setup captures once right away; this account has had it.
  let immediateCaptureTaken = false;
  // Signed in, no stored hold, no snapshot yet: held until this time.
  let pendingUntil = null;

  function reset() {
    held = false;
    holdUntil = null;
    pendingUntil = null;
    latestReleaseSnapshotAt = 0;
    accountUid = null;
    accountFromToken = false;
    releasedFor = null;
    heldThisSession = false;
    immediateCaptureTaken = false;
  }

  // Lets go once holdRecordingUntil has passed on this machine's clock.
  function settleExpiry() {
    if (held && holdUntil !== null && now() >= holdUntil) {
      held = false;
      releasedFor = 'expired';
    }
    if (pendingUntil !== null && now() >= pendingUntil) {
      pendingUntil = null;
    }
  }

  function hold(until) {
    held = true;
    holdUntil = until;
    heldThisSession = true;
    settleExpiry();
  }

  /**
   * The signed-in account, from the token main receives. A different uid than
   * before drops everything kept for the previous one; `persisted` (the stored
   * hold for this uid, `{ until }`, or null) then decides how it starts: held
   * from the stored value, or pending until its first snapshot (at most
   * PENDING_HOLD_MS).
   * @returns {boolean} whether the account changed
   */
  function setAccount(uid, persisted = null) {
    const nextUid = normalizeUid(uid);
    if (!nextUid) return false;
    if (nextUid === accountUid) {
      accountFromToken = true;
      return false;
    }
    const keepSessionState = accountUid === null && (held || releasedFor !== null || latestReleaseSnapshotAt > 0);
    if (!keepSessionState) reset();
    accountUid = nextUid;
    accountFromToken = true;
    if (keepSessionState) return true;
    if (persisted) {
      hold(normalizeUntil(persisted.until));
    } else {
      pendingUntil = now() + PENDING_HOLD_MS;
    }
    return true;
  }

  /**
   * @param {{hold?: unknown, until?: unknown, uid?: unknown, requestedAt?: unknown}} snapshot
   *   `requestedAt`: when the renderer asked for these settings (Date.now()).
   *   `until`: `settings.onboarding.holdRecordingUntil`.
   * @returns {boolean} whether the hold is active afterwards
   */
  function applySnapshot(snapshot) {
    const wantsHold = snapshot && snapshot.hold === true;
    const uid = normalizeUid(snapshot && snapshot.uid);
    const requestedAt = snapshot && Number.isFinite(snapshot.requestedAt) ? snapshot.requestedAt : null;
    const until = normalizeUntil(snapshot && snapshot.until);

    // Without an account on either side (the renderer's reset on sign-out, or
    // before anyone signed in) a snapshot says nothing about whoever signs in
    // next, so it must not stop their stored hold from applying.
    if (!uid && !accountUid) return isActive();

    if (uid && accountUid && uid !== accountUid) {
      // Main already knows who is signed in: this answer is the previous account's.
      if (accountFromToken) return isActive();
      // Otherwise this is the first sign of an account change.
      reset();
    }
    if (uid) accountUid = uid;
    // The account's own settings have arrived, whatever they say. A snapshot
    // without a uid is the renderer's sign-out reset, not this account's.
    if (uid) pendingUntil = null;

    if (!wantsHold) {
      held = false;
      holdUntil = null;
      if (requestedAt !== null && requestedAt > latestReleaseSnapshotAt) {
        latestReleaseSnapshotAt = requestedAt;
      }
      return isActive();
    }

    if (releasedFor !== null) return isActive();

    // A true that was requested before a newer false is stale. Without a
    // timestamp it cannot be ordered, so it is only trusted while no snapshot
    // has released the hold.
    if (latestReleaseSnapshotAt > 0 && (requestedAt === null || requestedAt < latestReleaseSnapshotAt)) {
      return isActive();
    }

    hold(until);
    return isActive();
  }

  /** "Start recording" from the setup flow. Sticks for this account until reset. */
  function release() {
    const wasHeld = isActive();
    held = false;
    pendingUntil = null;
    releasedFor = 'start-recording';
    return wasHeld;
  }

  /** Held, by the server or while the account's first snapshot is pending. */
  function isActive() {
    settleExpiry();
    return held === true || pendingUntil !== null;
  }

  /** Held only because the account's first snapshot has not arrived. Never stored. */
  function isPending() {
    settleExpiry();
    return held !== true && pendingUntil !== null;
  }

  /** Setup is finishing or finished on this machine: the account was held this session. */
  function wasHeldThisSession() {
    return heldThisSession;
  }

  /** True once per account session: the one immediate capture of a finished setup. */
  function takeImmediateCapture() {
    if (immediateCaptureTaken) return false;
    immediateCaptureTaken = true;
    return true;
  }

  /** When the active hold lets go by itself, or null. */
  function expiresAt() {
    if (!isActive()) return null;
    if (held) return holdUntil;
    return pendingUntil;
  }

  function getAccountUid() {
    return accountUid;
  }

  return {
    applySnapshot,
    setAccount,
    release,
    reset,
    isActive,
    isPending,
    wasHeldThisSession,
    takeImmediateCapture,
    expiresAt,
    getAccountUid
  };
}

/**
 * The uid in a Firebase ID token's payload. Read only to tell which account is
 * signed in; the token is never verified or trusted for anything else here.
 * @returns {string|null}
 */
function uidFromIdToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const uid = payload && (payload.user_id || payload.sub);
    return normalizeUid(uid);
  } catch (_) {
    return null;
  }
}

module.exports = { createOnboardingHold, uidFromIdToken, PENDING_HOLD_MS };
