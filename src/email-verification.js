// Decisions for the "confirm your email" screen shown after an email and
// password sign-in or sign-up whose address is not confirmed yet. Pure so it
// can be unit tested; the DOM and Firebase wiring lives in auth.js.

const RESEND_COOLDOWN_MS = 60 * 1000;
const POLL_INTERVAL_MS = 5 * 1000;
const POLL_WINDOW_MS = 5 * 60 * 1000;
const AUTO_SEND_INTERVAL_MS = 24 * 60 * 60 * 1000;

const TOO_MANY_REQUESTS = 'auth/too-many-requests';

// A send time in the future means the clock moved back: no wait then.
function resendCooldownRemainingMs(lastSentAt, now) {
  if (!Number.isFinite(lastSentAt) || lastSentAt > now) return 0;
  return Math.max(0, lastSentAt + RESEND_COOLDOWN_MS - now);
}

function canResendVerification(lastSentAt, now) {
  return resendCooldownRemainingMs(lastSentAt, now) === 0;
}

function resendButtonLabel(remainingMs) {
  if (!(remainingMs > 0)) return 'Resend email';
  return `Resend email (${Math.ceil(remainingMs / 1000)}s)`;
}

// The backend's own refusal of too many emails (accountSendVerificationEmail).
const TOO_MANY_EMAILS = 'functions/resource-exhausted';

function isTooManyEmails(error) {
  const code = error && error.code;
  return code === TOO_MANY_REQUESTS || code === TOO_MANY_EMAILS;
}

// The backend could not send (the function is not deployed yet, which fails
// its CORS check and reads as internal, or Postmark failed): Firebase's own
// email goes out instead. A refusal is never routed around.
function shouldUseFirebaseEmail(error) {
  const code = error && error.code;
  return code === 'functions/not-found' || code === 'functions/internal' || code === 'functions/unavailable';
}

// A send that worked, or one refused as too many, starts the wait before the
// next one. Other failures (offline) may be retried right away.
function startsResendCooldown(error) {
  if (!error) return true;
  return isTooManyEmails(error);
}

// The email goes out by itself only when none went out (by itself or with
// Resend) in the last 24 hours, so launching the app or signing in again does
// not send another. Never for an address that is already confirmed. Resend has
// only its own cooldown.
function shouldAutoSendVerification({ uid, emailVerified, lastSentAt, now }) {
  if (!uid || emailVerified === true) return false;
  if (!Number.isFinite(lastSentAt)) return true;
  // A send time in the future means the clock moved back: do not wait on it.
  if (lastSentAt > now) return true;
  return now - lastSentAt >= AUTO_SEND_INTERVAL_MS;
}

// Last send time per account, kept as JSON ({ uid: ms }) in local storage.
function parseVerificationSentAt(raw) {
  if (typeof raw !== 'string' || raw === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch (_) {
    return {};
  }
}

function storedVerificationSentAt(raw, uid) {
  const sentAt = parseVerificationSentAt(raw);
  if (!uid || !Object.prototype.hasOwnProperty.call(sentAt, uid)) return null;
  return Number.isFinite(sentAt[uid]) ? sentAt[uid] : null;
}

// Records a send for uid and forgets sends older than the auto-send interval.
function withVerificationSentAt(raw, uid, now) {
  const previous = parseVerificationSentAt(raw);
  const next = {};
  Object.keys(previous).forEach((key) => {
    const sentAt = previous[key];
    if (Number.isFinite(sentAt) && now - sentAt < AUTO_SEND_INTERVAL_MS) next[key] = sentAt;
  });
  if (uid) next[uid] = now;
  return JSON.stringify(next);
}

function shouldKeepPolling({ active, onView, pollStartedAt, now }) {
  if (!active || !onView) return false;
  if (!Number.isFinite(pollStartedAt)) return false;
  return now - pollStartedAt < POLL_WINDOW_MS;
}

function verificationSendErrorMessage(error) {
  const code = error && error.code ? String(error.code) : '';
  if (isTooManyEmails(error)) {
    return 'Too many emails. Try again later.';
  }
  if (code.includes('network')) {
    return 'Could not send. Try again.';
  }
  return 'Could not send. Try again in a minute.';
}

module.exports = {
  RESEND_COOLDOWN_MS,
  POLL_INTERVAL_MS,
  POLL_WINDOW_MS,
  AUTO_SEND_INTERVAL_MS,
  resendCooldownRemainingMs,
  canResendVerification,
  resendButtonLabel,
  startsResendCooldown,
  shouldUseFirebaseEmail,
  isTooManyEmails,
  shouldAutoSendVerification,
  storedVerificationSentAt,
  withVerificationSentAt,
  shouldKeepPolling,
  verificationSendErrorMessage
};
