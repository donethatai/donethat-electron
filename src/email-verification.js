// Decisions for the "confirm your email" screen shown after an email and
// password sign-in or sign-up whose address is not confirmed yet. Pure so it
// can be unit tested; the DOM and Firebase wiring lives in auth.js.

const RESEND_COOLDOWN_MS = 60 * 1000;
const POLL_INTERVAL_MS = 5 * 1000;
const POLL_WINDOW_MS = 5 * 60 * 1000;

const TOO_MANY_REQUESTS = 'auth/too-many-requests';

function resendCooldownRemainingMs(lastSentAt, now) {
  if (!Number.isFinite(lastSentAt)) return 0;
  return Math.max(0, lastSentAt + RESEND_COOLDOWN_MS - now);
}

function canResendVerification(lastSentAt, now) {
  return resendCooldownRemainingMs(lastSentAt, now) === 0;
}

function resendButtonLabel(remainingMs) {
  if (!(remainingMs > 0)) return 'Resend email';
  return `Resend email (${Math.ceil(remainingMs / 1000)}s)`;
}

// A send that worked, or one Firebase refused as too many, starts the wait
// before the next one. Other failures (offline) may be retried right away.
function startsResendCooldown(error) {
  if (!error) return true;
  return error.code === TOO_MANY_REQUESTS;
}

// The email goes out by itself once per account per app session. After that
// only the Resend button sends one, so signing in again does not.
function shouldAutoSendVerification(autoSentUids, uid) {
  if (!uid) return false;
  return !autoSentUids.has(uid);
}

function shouldKeepPolling({ active, onView, pollStartedAt, now }) {
  if (!active || !onView) return false;
  if (!Number.isFinite(pollStartedAt)) return false;
  return now - pollStartedAt < POLL_WINDOW_MS;
}

function verificationSendErrorMessage(error) {
  const code = error && error.code ? String(error.code) : '';
  if (code === TOO_MANY_REQUESTS) {
    return 'Too many emails sent. Wait a few minutes, then try again.';
  }
  if (code.includes('network')) {
    return 'Could not send the email. Check your connection and try again.';
  }
  return 'Could not send the email. Try again in a minute.';
}

module.exports = {
  RESEND_COOLDOWN_MS,
  POLL_INTERVAL_MS,
  POLL_WINDOW_MS,
  resendCooldownRemainingMs,
  canResendVerification,
  resendButtonLabel,
  startsResendCooldown,
  shouldAutoSendVerification,
  shouldKeepPolling,
  verificationSendErrorMessage
};
