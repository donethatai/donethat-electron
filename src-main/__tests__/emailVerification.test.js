const {
  RESEND_COOLDOWN_MS,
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
} = require('../../src/email-verification');

describe('who sends the email', () => {
  test("Firebase's email goes out only when our backend could not send", () => {
    expect(shouldUseFirebaseEmail({ code: 'functions/not-found' })).toBe(true);
    expect(shouldUseFirebaseEmail({ code: 'functions/internal' })).toBe(true);
    expect(shouldUseFirebaseEmail({ code: 'functions/unavailable' })).toBe(true);
    expect(shouldUseFirebaseEmail({ code: 'functions/resource-exhausted' })).toBe(false);
    expect(shouldUseFirebaseEmail({ code: 'functions/unauthenticated' })).toBe(false);
    expect(shouldUseFirebaseEmail(null)).toBe(false);
  });

  test("too many emails reads the same from the backend and from Firebase", () => {
    expect(isTooManyEmails({ code: 'functions/resource-exhausted' })).toBe(true);
    expect(isTooManyEmails({ code: 'auth/too-many-requests' })).toBe(true);
    expect(isTooManyEmails({ code: 'functions/internal' })).toBe(false);
    expect(startsResendCooldown({ code: 'functions/resource-exhausted' })).toBe(true);
    expect(verificationSendErrorMessage({ code: 'functions/resource-exhausted' })).toBe('Too many emails. Try again later.');
  });
});

describe('resend cooldown', () => {
  const sentAt = 1_000_000;

  test('nothing sent yet: can send right away', () => {
    expect(resendCooldownRemainingMs(undefined, sentAt)).toBe(0);
    expect(canResendVerification(undefined, sentAt)).toBe(true);
  });

  test('blocked for 60 seconds after a send', () => {
    expect(RESEND_COOLDOWN_MS).toBe(60 * 1000);
    expect(canResendVerification(sentAt, sentAt)).toBe(false);
    expect(resendCooldownRemainingMs(sentAt, sentAt + 59 * 1000)).toBe(1000);
    expect(canResendVerification(sentAt, sentAt + 59 * 1000)).toBe(false);
  });

  test('allowed again once the 60 seconds are over', () => {
    expect(canResendVerification(sentAt, sentAt + RESEND_COOLDOWN_MS)).toBe(true);
    expect(resendCooldownRemainingMs(sentAt, sentAt + 2 * RESEND_COOLDOWN_MS)).toBe(0);
  });

  test('a send time in the future (clock moved back) leaves no wait', () => {
    expect(resendCooldownRemainingMs(sentAt + 60 * 60 * 1000, sentAt)).toBe(0);
    expect(canResendVerification(sentAt + 1, sentAt)).toBe(true);
  });

  test('button label counts down in whole seconds', () => {
    expect(resendButtonLabel(0)).toBe('Resend email');
    expect(resendButtonLabel(59_001)).toBe('Resend email (60s)');
    expect(resendButtonLabel(1)).toBe('Resend email (1s)');
  });

  test('a send that worked or was rate limited starts the cooldown; a network failure does not', () => {
    expect(startsResendCooldown(null)).toBe(true);
    expect(startsResendCooldown({ code: 'auth/too-many-requests' })).toBe(true);
    expect(startsResendCooldown({ code: 'auth/network-request-failed' })).toBe(false);
  });
});

describe('automatic send', () => {
  const now = 10 * AUTO_SEND_INTERVAL_MS;
  const base = { uid: 'user-a', emailVerified: false, lastSentAt: null, now };

  test('sends when nothing went out yet', () => {
    expect(shouldAutoSendVerification(base)).toBe(true);
  });

  test('one record of the last send drives both the Resend wait and the automatic send', () => {
    const raw = withVerificationSentAt(null, 'user-a', now);
    const lastSentAt = storedVerificationSentAt(raw, 'user-a');
    // Signing in again in the same session, a few seconds later.
    expect(shouldAutoSendVerification({ ...base, lastSentAt, now: now + 5000 })).toBe(false);
    expect(resendCooldownRemainingMs(lastSentAt, now + 5000)).toBe(RESEND_COOLDOWN_MS - 5000);
  });

  test('at most once a day per account, across launches', () => {
    expect(AUTO_SEND_INTERVAL_MS).toBe(24 * 60 * 60 * 1000);
    expect(shouldAutoSendVerification({ ...base, lastSentAt: now - 60 * 1000 })).toBe(false);
    expect(shouldAutoSendVerification({ ...base, lastSentAt: now - AUTO_SEND_INTERVAL_MS + 1 })).toBe(false);
    expect(shouldAutoSendVerification({ ...base, lastSentAt: now - AUTO_SEND_INTERVAL_MS })).toBe(true);
  });

  test('a send time in the future (clock moved back) does not block it', () => {
    expect(shouldAutoSendVerification({ ...base, lastSentAt: now + 60 * 1000 })).toBe(true);
  });

  test('never once the address is confirmed', () => {
    expect(shouldAutoSendVerification({ ...base, emailVerified: true })).toBe(false);
  });

  test('never without an account', () => {
    expect(shouldAutoSendVerification({ ...base, uid: null })).toBe(false);
  });

  test('send times are kept per account across launches', () => {
    let raw = null;
    expect(storedVerificationSentAt(raw, 'user-a')).toBeNull();

    raw = withVerificationSentAt(raw, 'user-a', now);
    raw = withVerificationSentAt(raw, 'user-b', now + 1000);
    expect(storedVerificationSentAt(raw, 'user-a')).toBe(now);
    expect(storedVerificationSentAt(raw, 'user-b')).toBe(now + 1000);
    expect(storedVerificationSentAt(raw, 'user-c')).toBeNull();

    // A launch an hour later: user-a got one within the day, so no auto send.
    expect(shouldAutoSendVerification({
      ...base,
      lastSentAt: storedVerificationSentAt(raw, 'user-a'),
      now: now + 60 * 60 * 1000
    })).toBe(false);
  });

  test('old send times are dropped and bad stored values are ignored', () => {
    const raw = withVerificationSentAt(
      JSON.stringify({ old: now - AUTO_SEND_INTERVAL_MS, recent: now - 1000, bad: 'x' }),
      'user-a',
      now
    );
    expect(JSON.parse(raw)).toEqual({ recent: now - 1000, 'user-a': now });
    expect(storedVerificationSentAt('not json', 'user-a')).toBeNull();
    expect(storedVerificationSentAt('[1,2]', '0')).toBeNull();
    expect(storedVerificationSentAt(JSON.stringify({ 'user-a': 'x' }), 'user-a')).toBeNull();
  });
});

describe('polling for the confirmation', () => {
  const startedAt = 5_000_000;
  const base = { active: true, onView: true, pollStartedAt: startedAt };

  test('keeps polling while the screen is open, within the window', () => {
    expect(shouldKeepPolling({ ...base, now: startedAt + 1000 })).toBe(true);
    expect(shouldKeepPolling({ ...base, now: startedAt + POLL_WINDOW_MS - 1 })).toBe(true);
  });

  test('stops after a few minutes', () => {
    expect(POLL_WINDOW_MS).toBeLessThanOrEqual(10 * 60 * 1000);
    expect(shouldKeepPolling({ ...base, now: startedAt + POLL_WINDOW_MS })).toBe(false);
  });

  test('stops when the screen is left or the wait has ended', () => {
    expect(shouldKeepPolling({ ...base, onView: false, now: startedAt })).toBe(false);
    expect(shouldKeepPolling({ ...base, active: false, now: startedAt })).toBe(false);
    expect(shouldKeepPolling({ ...base, pollStartedAt: null, now: startedAt })).toBe(false);
  });
});

describe('send error messages', () => {
  test('too many requests gets a plain message', () => {
    expect(verificationSendErrorMessage({ code: 'auth/too-many-requests', message: 'TOO_MANY_ATTEMPTS_TRY_LATER' }))
      .toBe('Too many emails. Try again later.');
  });

  test('network and other errors do not leak raw Firebase text', () => {
    expect(verificationSendErrorMessage({ code: 'auth/network-request-failed' })).toBe('Could not send. Try again.');
    const other = verificationSendErrorMessage({ code: 'auth/internal-error', message: 'INTERNAL' });
    expect(other).not.toMatch(/INTERNAL/);
  });
});

describe('a verified sign-in ends the wait', () => {
  test('runSignInCompletion stops the email wait before the settings load', () => {
    const source = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'src', 'auth.js'), 'utf8');
    const body = source.slice(source.indexOf('async function runSignInCompletion'), source.indexOf('// Waiting for the user to confirm their email.'));
    const stop = body.indexOf('if (user.emailVerified && emailVerification) {');
    expect(stop).toBeGreaterThan(-1);
    expect(body.indexOf('stopEmailVerification();', stop)).toBeGreaterThan(stop);
    expect(body.indexOf('await loadUserSettingsCallback()')).toBeGreaterThan(stop);
  });
});
