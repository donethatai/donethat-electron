const {
    signInWithEmailAndPassword,
    createUserWithEmailAndPassword,
    onAuthStateChanged,
    signOut,
    signInWithCustomToken,
    getMultiFactorResolver,
    TotpMultiFactorGenerator
  } = require("firebase/auth");

const ipcRenderer = window.electronAPI;

// Import auth instance from firebase.js and analytics functions directly
const { auth, authPersistenceReady } = require('./firebase.js');
const { sendVerificationEmailToSelf, sendPasswordReset, lookupSignInMethod } = require('./account-emails.js');
const { logAnalyticsEvent, setAnalyticsUserProperties } = require('./analytics.js');
const { updateAuthState, isAuthenticated, getCurrentView } = require('./app-state.js');
const { resetSummaryState } = require('./dashboard.js');
// Centralized in-app banner
const { showBanner, hideBanner } = require('./notify.js');
const {
  getLocalStorageUnavailableUserMessage,
  isLocalStorageUnavailableError
} = require('./storage-errors.js');
const {
  POLL_INTERVAL_MS,
  resendCooldownRemainingMs,
  resendButtonLabel,
  startsResendCooldown,
  shouldAutoSendVerification,
  storedVerificationSentAt,
  withVerificationSentAt,
  shouldKeepPolling,
  verificationSendErrorMessage
} = require('./email-verification.js');
function hideModal() { try { hideBanner(); } catch (_) {} }

const signInForm = document.getElementById("signInForm");
const signUpForm = document.getElementById("signUpForm");
const resetForm = document.getElementById("resetForm");
const googleSignInBtn = document.getElementById("googleSignInBtn");
const googleSignInLabel = document.getElementById("googleSignInLabel");
const googleSignInIcon = document.getElementById("googleSignInIcon");
const googleSignInSpinner = document.getElementById("googleSignInSpinner");
const googleSignInPending = document.getElementById("googleSignInPending");
const googleSignInHint = document.getElementById("googleSignInHint");
const googleSignInReopen = document.getElementById("googleSignInReopen");
const googleSignInCancel = document.getElementById("googleSignInCancel");

const verifyEmailAddress = document.getElementById("verifyEmailAddress");
const verifyEmailError = document.getElementById("verifyEmailError");
const verifyEmailDoneBtn = document.getElementById("verifyEmailDoneBtn");
const verifyEmailResendBtn = document.getElementById("verifyEmailResendBtn");
const verifyEmailSignOut = document.getElementById("verifyEmailSignOut");

const GOOGLE_SIGN_IN_LABELS = {
  idle: 'Sign in with Google',
  opening: 'Opening browser…',
  waiting: 'Waiting for Google…'
};
let googleSignInState = 'idle';

const backToSignIn = document.getElementById("backToSignIn");

const showResetPassword = document.getElementById("showResetPassword");
const backToSignInFromReset = document.getElementById("backToSignInFromReset");

let mfaResolver = null;
let mfaSelectedHintIndex = 0;

let loadUserSettingsCallback;
let showSpinner;
let hideSpinner;
let navigateToView;

let userIdToken;

// Add these error categories at the top level
const AUTH_ERROR_TYPES = {
  CRITICAL: 'critical',      // User disabled, invalid token
  TEMPORARY: 'temporary',    // Network issues, rate limits
  SESSION: 'session'         // Refresh token expired
};

// Add at the top level with other state
let retryCount = 0;
const INITIAL_RETRY_DELAY = 5000; // 5 seconds
const MAX_RETRIES = 7; // 7 retries: 5s, 10s, 20s, 40s, 80s, 160s, 320s

// When we've hit max retries while offline, wait for online event to retry
let waitingForOnline = false;
let onlineListenerBound = null;
let localStorageUnavailableBannerShown = false;

function showLocalStorageUnavailableBanner() {
  if (localStorageUnavailableBannerShown) return;
  localStorageUnavailableBannerShown = true;
  showBanner(getLocalStorageUnavailableUserMessage(), { title: 'Local Storage Unavailable', sticky: true });
}

// Helper to get next retry delay with exponential backoff
// We use exponential backoff to avoid overwhelming the server during issues
// but still retry quickly enough to handle temporary network blips
function getNextRetryDelay() {
  return INITIAL_RETRY_DELAY * Math.pow(2, retryCount);
}

// Helper to categorize Firebase auth errors
function categorizeAuthError(error) {
  // Only these are permanent issues that require logout
  if (error.code === 'auth/user-disabled' ||
      error.code === 'auth/invalid-refresh-token' ||
      error.code === 'auth/user-not-found' ||
      error.code === 'auth/user-token-expired' ||
      error.code === 'auth/id-token-revoked') {
    return AUTH_ERROR_TYPES.CRITICAL;
  }
  return AUTH_ERROR_TYPES.TEMPORARY;
}

// Enhanced error handling function
async function handleAuthError(error) {
  if (isLocalStorageUnavailableError(error)) {
    console.error('Auth storage error:', error?.message || error);
    logAnalyticsEvent('auth_local_storage_unavailable', {
      error_message: error?.message || String(error)
    });
    showLocalStorageUnavailableBanner();
    if (typeof hideSpinner === 'function') hideSpinner();
    return;
  }

  const errorType = categorizeAuthError(error);
  
  console.error('Auth error:', error?.code, error?.message, errorType);
  if (retryCount > 0 || errorType === AUTH_ERROR_TYPES.CRITICAL) {
    console.log('=== Auth Error Handler ===');
    console.log('Error details:', error?.code, error?.message);
    console.log('Current retry count:', retryCount);
  }
  
  if (errorType === AUTH_ERROR_TYPES.CRITICAL) {
    console.log('Handling CRITICAL error - initiating logout');
    // Show error notification for critical errors - sticky banner
    showBanner('Authentication error. Please sign in again.', { title: 'Auth Error', sticky: true });
    
    // Only logout for permanent issues
    if (auth.currentUser) {
      logAnalyticsEvent('auth_error_critical', {
        error_code: error.code,
        error_message: error.message
      });
      hideSpinner();
      await performFullLogout();
    }
  } else {
    // For temporary errors (network issues, rate limits, etc):
    if (retryCount < MAX_RETRIES) {
      const isOffline = (typeof navigator !== 'undefined' && navigator.onLine === false);

      // Show notification for retry > 0
      if (retryCount > 0) {
        showBanner('Connection issue. Please check your internet connection.', { title: 'Network Issue', sticky: false, noFocus: true });
      }

      logAnalyticsEvent('auth_error_retry', {
        error_code: error.code,
        error_message: error.message,
        retry_count: retryCount + 1,
        offline: isOffline
      });

      if (isOffline) {
        // Pause timer-based backoff; wait for online to continue immediately
        if (!waitingForOnline) {
          waitingForOnline = true;
          onlineListenerBound = () => {
            try { window.removeEventListener('online', onlineListenerBound); } catch (_) {}
            waitingForOnline = false;
            // Proceed with the next retry step immediately upon connectivity
            retryCount++;
            if (auth.currentUser) {
              refreshAuthToken();
            }
          };
          try { window.addEventListener('online', onlineListenerBound, { once: true }); } catch (_) {}
        }
      } else {
        // Online: continue with exponential backoff timer
        retryCount++;
        const delay = getNextRetryDelay();
        setTimeout(() => {
          if (auth.currentUser) {
            refreshAuthToken();
          }
        }, delay);
      }
    } else {
      // Max retries reached. If offline, stop backoff and wait for online to retry immediately
      const isOffline = (typeof navigator !== 'undefined' && navigator.onLine === false);
      showBanner('Connection issue. Waiting to retry when back online…', { title: 'Network Issue', sticky: false, noFocus: true });

      logAnalyticsEvent('auth_error_max_retries', {
        error_code: error.code,
        error_message: error.message,
        offline: isOffline
      });

      if (isOffline && !waitingForOnline) {
        waitingForOnline = true;
        onlineListenerBound = () => {
          try {
            window.removeEventListener('online', onlineListenerBound);
          } catch (_) {}
          waitingForOnline = false;
          // Reset retry counter and attempt immediately
          retryCount = 0;
          if (auth.currentUser) {
            refreshAuthToken();
          }
        };
        try { window.addEventListener('online', onlineListenerBound, { once: true }); } catch (_) {}
      }
      hideSpinner();
    }
  }
}

function initializeAuth(onSettingsUpdate, showBlockingSpinner, hideBlockingSpinner, viewNavigator) {
    loadUserSettingsCallback = onSettingsUpdate;
    showSpinner = showBlockingSpinner;
    hideSpinner = hideBlockingSpinner;
    navigateToView = viewNavigator;

    try {
      window.addEventListener('donethat:local-storage-unavailable', showLocalStorageUnavailableBanner);
      if (window.__donethatLocalStorageUnavailableDetected) {
        showLocalStorageUnavailableBanner();
      }
    } catch (_) {}

    authPersistenceReady.then((result) => {
      if (result?.localStorageUnavailable) {
        showLocalStorageUnavailableBanner();
      }
    }).catch((error) => {
      console.warn('Unexpected auth persistence readiness error:', error?.message || error);
    });
}

// Listen for logout event from tray menu at module level
ipcRenderer.on('logout', async () => {
  await performFullLogout();
});

// Listen for token refresh requests from main process
ipcRenderer.on('refresh-token', async () => {
  // Reset retry count when a new capture cycle starts
  retryCount = 0;
  // Hide any previous error notifications
  hideModal();
  await refreshAuthToken();
});

// Listen for auth errors from main process
ipcRenderer.on('auth-error', (error) => {
  handleAuthError(error || { code: 'unknown', message: 'Unknown auth error' });
});

// Function to refresh Firebase auth token
async function refreshAuthToken() {
  if (retryCount > 0) {
    console.log('=== Token Refresh ===');
    console.log('Current retry count:', retryCount);
    console.log('Has current user:', !!auth.currentUser);
  }
  
  try {
    if (auth.currentUser) {
      // An unconfirmed email is not signed in as far as main is concerned.
      if (!auth.currentUser.emailVerified) return null;
      if (retryCount > 0) {
        console.log('Getting new token...');
      }
      const newToken = await auth.currentUser.getIdToken(true);
      if (retryCount > 0) {
        console.log('Token refresh successful');
        // Hide error notification on successful refresh
        hideModal();
      }
      updateAuthState(true, newToken);
      ipcRenderer.send('token-refreshed', newToken);
      // Reset retry count on successful refresh
      retryCount = 0;
      return newToken;
    } else {
      console.log('No current user - cannot refresh token');
      return null;
    }
  } catch (error) {
    console.log('Token refresh failed:', error?.code, error?.message);
    await handleAuthError(error);
    return null;
  }
}

// Firebase only fires onAuthStateChanged when the signed-in uid changes. Signing in
// again as the user it already holds (e.g. after the token fetch failed offline at
// startup) fires nothing, so every sign-in path also calls completeSignIn directly.
const SIGN_IN_STALL_MS = 90 * 1000;
const SIGN_IN_TOKEN_RETRY_MS = 60 * 1000;
const MAX_TOKEN_ATTEMPTS = 6; // waits 1s, 2s, 4s, 8s, 16s between attempts

let completedSignInUid = null;
let signInInFlight = null; // { uid, promise }
// Bumped on every sign-out so a completion still running from the previous
// session can neither be reused nor change state for the next one.
let authSessionGeneration = 0;
let signInStage = 'idle';
let signInStallTimer = null;
let signInStallBannerShown = false;
let signInTokenRetryTimer = null;
let signInTokenRetryListener = null;
let tokenRefreshInterval = null;

function logAuthStep(step, fields = {}) {
  try { ipcRenderer.send('auth:step', { step, fields }); } catch (_) {}
}

function isOnline() {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

function armSignInWatchdog(stage) {
  signInStage = stage;
  if (signInStallTimer) clearTimeout(signInStallTimer);
  signInStallTimer = setTimeout(handleSignInStall, SIGN_IN_STALL_MS);
}

function disarmSignInWatchdog() {
  if (signInStallTimer) clearTimeout(signInStallTimer);
  signInStallTimer = null;
  signInStage = 'idle';
}

function handleSignInStall() {
  signInStallTimer = null;
  logAuthStep('stalled', { stage: signInStage, online: isOnline() });
  logAnalyticsEvent('sign_in_stalled', { stage: signInStage });
  hideSpinner();
  signInStallBannerShown = true;
  showBanner("Sign-in didn't finish. Restart DoneThat to try again.", {
    title: 'Sign In',
    sticky: true,
    action: { label: 'Restart', channel: 'app:relaunch', payload: null }
  });
}

function cancelSignInTokenRetry() {
  if (signInTokenRetryTimer) clearTimeout(signInTokenRetryTimer);
  signInTokenRetryTimer = null;
  if (signInTokenRetryListener) {
    try { window.removeEventListener('online', signInTokenRetryListener); } catch (_) {}
    signInTokenRetryListener = null;
  }
}

// Finish signing in the user Firebase already holds once the connection is back,
// or every minute in case the OS never reported it as gone.
function scheduleSignInTokenRetry() {
  cancelSignInTokenRetry();
  const retry = () => {
    cancelSignInTokenRetry();
    if (auth.currentUser) completeSignIn(auth.currentUser, 'token-retry');
  };
  signInTokenRetryListener = retry;
  try { window.addEventListener('online', retry, { once: true }); } catch (_) {}
  signInTokenRetryTimer = setTimeout(retry, SIGN_IN_TOKEN_RETRY_MS);
}

async function fetchIdTokenWithRetries(user) {
  for (let attempt = 1; attempt <= MAX_TOKEN_ATTEMPTS; attempt++) {
    const current = auth.currentUser;
    if (!current || current.uid !== user.uid) return null;
    try {
      const token = await current.getIdToken();
      if (token) return token;
    } catch (error) {
      if (attempt === MAX_TOKEN_ATTEMPTS) {
        logAuthStep('token-error', { code: error?.code, online: isOnline() });
        return null;
      }
      await new Promise(resolve => setTimeout(resolve, 1000 * Math.pow(2, attempt - 1)));
    }
  }
  return null;
}

function startTokenRefreshInterval() {
  if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
  tokenRefreshInterval = setInterval(async () => {
    if (auth.currentUser) {
      await refreshAuthToken();
    } else {
      clearInterval(tokenRefreshInterval);
      tokenRefreshInterval = null;
    }
  }, 45 * 60 * 1000); // Refresh every 45 minutes
}

function completeSignIn(user, source) {
  if (!user) return Promise.resolve();
  if (signInInFlight && signInInFlight.uid === user.uid) return signInInFlight.promise;
  if (completedSignInUid === user.uid && isAuthenticated()) {
    disarmSignInWatchdog();
    hideSpinner();
    return Promise.resolve();
  }
  const promise = runSignInCompletion(user, source).finally(() => {
    if (signInInFlight && signInInFlight.promise === promise) signInInFlight = null;
  });
  signInInFlight = { uid: user.uid, promise };
  return promise;
}

async function runSignInCompletion(user, source) {
  const startedAt = Date.now();
  const generation = authSessionGeneration;
  const isStale = () => generation !== authSessionGeneration;
  logAuthStep('completing', { source, online: isOnline() });
  cancelSignInTokenRetry();
  armSignInWatchdog('token');
  try {
    // Reset retry count on successful auth
    retryCount = 0;
    // Hide any error notifications
    hideModal();
    // Signed in another way (e.g. email) while a Google browser sign-in was pending
    cancelGoogleSignIn();

    if (emailVerification && emailVerification.uid !== user.uid) stopEmailVerification();
    // Confirmed while the wait was showing (e.g. a Google sign-in as the same
    // account): end the wait, or the settings load below would skip the
    // dashboard and leave this user on "Confirm your email".
    if (user.emailVerified && emailVerification) {
      logAuthStep('verify-email-ended-by-sign-in', { source });
      stopEmailVerification();
    }

    // Unconfirmed email: stay signed in to Firebase but not to the app. Main
    // gets no token (no recording, no web app) until the email is confirmed.
    if (!user.emailVerified) {
      disarmSignInWatchdog();
      logAuthStep('email-not-verified', { source });
      hideSpinner();
      enterEmailVerification(user, source);
      return;
    }

    const token = await fetchIdTokenWithRetries(user);
    if (isStale()) return;
    if (!token) {
      disarmSignInWatchdog();
      hideSpinner();
      if (auth.currentUser?.uid !== user.uid) return;
      console.error('Failed to get token after retries');
      logAuthStep('token-failed', { source, online: isOnline() });
      // Don't logout - Firebase still holds the user; finish once we can reach it
      showBanner('Connection issue. Waiting to retry when back online…', { title: 'Network Issue', sticky: false, noFocus: true });
      scheduleSignInTokenRetry();
      return;
    }

    signInStage = 'settings';
    completedSignInUid = user.uid;
    updateAuthState(true, token);
    ipcRenderer.send("login", token);

    // Create overlay window when user signs in
    ipcRenderer.send("create-overlay-if-needed");

    // Set user properties for analytics
    setAnalyticsUserProperties({
      user_id: user.uid,
      email_verified: user.emailVerified
    });

    // Log sign in event
    logAnalyticsEvent('user_signed_in', {
      method: user.providerData[0]?.providerId || 'email',
      email_verified: user.emailVerified
    });

    startTokenRefreshInterval();

    if (loadUserSettingsCallback) {
      // loadUserSettingsCallback hides the spinner when done
      await loadUserSettingsCallback();
    } else {
      hideSpinner();
    }
    if (isStale()) return;

    disarmSignInWatchdog();
    if (signInStallBannerShown) {
      signInStallBannerShown = false;
      hideModal();
    }
    logAuthStep('completed', { source, ms: Date.now() - startedAt });
  } catch (error) {
    if (isStale()) return;
    console.error("Auth state change error:", error);
    logAuthStep('completion-error', { source, stage: signInStage, code: error?.code });
    disarmSignInWatchdog();
    hideSpinner();
    navigateToView('signin');
  }
}

// Waiting for the user to confirm their email. Main stays signed out meanwhile:
// no 'login' or 'token-refreshed' is sent until the email is confirmed.
let emailVerification = null; // { uid, email, pollTimer, pollStartedAt, cooldownTimer, checking }
// The one record of when each account was last sent the email (JSON
// { uid: ms }): the Resend cooldown and the once-a-day automatic send both read
// it. Loaded from local storage on first use and written back on every send, so
// it holds across launches; without local storage it still holds for the session.
const VERIFICATION_SENT_AT_STORAGE_KEY = 'emailVerificationSentAt';
let verificationSentAtRecord;

function lastVerificationSentAt(uid) {
  if (verificationSentAtRecord === undefined) {
    try {
      verificationSentAtRecord = window.localStorage.getItem(VERIFICATION_SENT_AT_STORAGE_KEY);
    } catch (_) {
      verificationSentAtRecord = null;
    }
  }
  return storedVerificationSentAt(verificationSentAtRecord, uid);
}

function recordVerificationSent(uid, now) {
  lastVerificationSentAt(uid);
  verificationSentAtRecord = withVerificationSentAt(verificationSentAtRecord, uid, now);
  try {
    window.localStorage.setItem(VERIFICATION_SENT_AT_STORAGE_KEY, verificationSentAtRecord);
  } catch (_) {}
}

function isAwaitingEmailVerification() {
  return emailVerification !== null;
}

/** Shows an error under the screen's line (kind 'error'), or clears it (anything else). */
function setVerifyEmailMessage(kind, text) {
  if (verifyEmailError) {
    verifyEmailError.textContent = kind === 'error' ? text : '';
    verifyEmailError.classList.toggle('hidden', kind !== 'error');
  }
}

function updateVerifyEmailResendButton() {
  const state = emailVerification;
  if (!state || !verifyEmailResendBtn) return;
  if (state.cooldownTimer) clearTimeout(state.cooldownTimer);
  state.cooldownTimer = null;
  const remaining = resendCooldownRemainingMs(lastVerificationSentAt(state.uid), Date.now());
  verifyEmailResendBtn.disabled = remaining > 0 || state.sending === true;
  verifyEmailResendBtn.textContent = resendButtonLabel(remaining);
  if (remaining > 0) {
    state.cooldownTimer = setTimeout(updateVerifyEmailResendButton, Math.min(1000, remaining));
  }
}

function onVerifyEmailWindowFocus() {
  checkEmailVerified('focus');
}

function startEmailVerificationPolling() {
  const state = emailVerification;
  if (!state) return;
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollStartedAt = Date.now();
  state.pollTimer = setInterval(() => {
    const keepPolling = shouldKeepPolling({
      active: emailVerification === state,
      onView: getCurrentView() === 'verify-email',
      pollStartedAt: state.pollStartedAt,
      now: Date.now()
    });
    if (!keepPolling) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
      if (emailVerification === state) logAuthStep('verify-email-poll-stopped');
      return;
    }
    checkEmailVerified('poll');
  }, POLL_INTERVAL_MS);
}

function stopEmailVerification() {
  const state = emailVerification;
  if (!state) return;
  emailVerification = null;
  if (state.pollTimer) clearInterval(state.pollTimer);
  if (state.cooldownTimer) clearTimeout(state.cooldownTimer);
  state.pollTimer = null;
  state.cooldownTimer = null;
  try { window.removeEventListener('focus', onVerifyEmailWindowFocus); } catch (_) {}
}

function enterEmailVerification(user, source) {
  if (emailVerification && emailVerification.uid === user.uid) {
    navigateToView('verify-email');
    if (!emailVerification.pollTimer) startEmailVerificationPolling();
    updateVerifyEmailResendButton();
    return;
  }
  stopEmailVerification();
  emailVerification = {
    uid: user.uid,
    email: user.email || '',
    pollTimer: null,
    pollStartedAt: null,
    cooldownTimer: null,
    checking: false,
    sending: false
  };
  if (verifyEmailAddress) verifyEmailAddress.textContent = emailVerification.email;
  setVerifyEmailMessage(null, '');
  navigateToView('verify-email');
  try { window.addEventListener('focus', onVerifyEmailWindowFocus); } catch (_) {}
  startEmailVerificationPolling();
  logAuthStep('verify-email-waiting', { source });
  logAnalyticsEvent('email_verification_waiting', { source });

  updateVerifyEmailResendButton();
  autoSendVerificationIfDue(emailVerification);
}

// The emailVerified flag can be stale (e.g. confirmed while the app was
// closed), so reload the account first: confirmed continues the sign-in,
// otherwise send only if shouldAutoSendVerification allows it.
async function autoSendVerificationIfDue(state) {
  const user = auth.currentUser;
  if (!user || user.uid !== state.uid) return;
  try {
    await user.reload();
  } catch (error) {
    // Unknown, so go by the stored send time; a failed send shows its own error.
    logAuthStep('verify-email-reload-error', { source: 'auto', code: error?.code });
  }
  if (emailVerification !== state) return;
  const current = auth.currentUser;
  if (!current || current.uid !== state.uid) return;
  if (current.emailVerified) {
    checkEmailVerified('auto');
    return;
  }
  const due = shouldAutoSendVerification({
    uid: state.uid,
    emailVerified: current.emailVerified,
    lastSentAt: lastVerificationSentAt(state.uid),
    now: Date.now()
  });
  if (!due) {
    logAuthStep('verify-email-auto-send-skipped');
    return;
  }
  sendVerificationEmail('auto');
}

async function sendVerificationEmail(trigger) {
  const state = emailVerification;
  const user = auth.currentUser;
  if (!state || state.sending || !user || user.uid !== state.uid) return;
  if (resendCooldownRemainingMs(lastVerificationSentAt(state.uid), Date.now()) > 0) {
    updateVerifyEmailResendButton();
    return;
  }
  state.sending = true;
  updateVerifyEmailResendButton();
  let sendError = null;
  try {
    await sendVerificationEmailToSelf(user);
  } catch (error) {
    sendError = error;
  }
  state.sending = false;
  if (startsResendCooldown(sendError)) {
    recordVerificationSent(state.uid, Date.now());
  }
  if (emailVerification !== state) return;

  if (sendError) {
    logAuthStep('verify-email-send-error', { source: trigger, code: sendError?.code });
    logAnalyticsEvent('verification_email_error', {
      trigger,
      error_code: sendError?.code,
      error_message: sendError?.message
    });
    setVerifyEmailMessage('error', verificationSendErrorMessage(sendError));
  } else {
    logAuthStep('verify-email-sent', { source: trigger });
    logAnalyticsEvent('verification_email_sent', { trigger });
    // The resend countdown already shows it went out; the screen says where to look.
    setVerifyEmailMessage(null, '');
    // A new email is a fresh reason to watch for the confirmation.
    if (!emailVerification.pollTimer) startEmailVerificationPolling();
  }
  updateVerifyEmailResendButton();
}

async function checkEmailVerified(trigger) {
  const state = emailVerification;
  if (!state || state.checking) return;
  const user = auth.currentUser;
  if (!user || user.uid !== state.uid) {
    stopEmailVerification();
    return;
  }
  const fromButton = trigger === 'button';
  state.checking = true;
  if (fromButton && verifyEmailDoneBtn) verifyEmailDoneBtn.disabled = true;
  try {
    try {
      await user.reload();
    } catch (error) {
      if (emailVerification !== state) return;
      logAuthStep('verify-email-check-error', { source: trigger, code: error?.code });
      if (categorizeAuthError(error) === AUTH_ERROR_TYPES.CRITICAL) {
        stopEmailVerification();
        showBanner('Authentication error. Please sign in again.', { title: 'Auth Error', sticky: true });
        await performFullLogout();
        return;
      }
      if (fromButton) setVerifyEmailMessage('error', 'Could not check. Try again.');
      return;
    }
    if (emailVerification !== state) return;

    const current = auth.currentUser;
    if (!current || current.uid !== state.uid) {
      stopEmailVerification();
      return;
    }
    if (!current.emailVerified) {
      if (fromButton) {
        setVerifyEmailMessage('error', 'Not confirmed yet.');
        if (!state.pollTimer) startEmailVerificationPolling();
      }
      return;
    }

    logAuthStep('email-verified', { source: trigger });
    logAnalyticsEvent('email_verified', { trigger });
    showSpinner();
    try {
      // The backend reads the email_verified claim, which only a new token carries.
      await current.getIdToken(true);
    } catch (error) {
      hideSpinner();
      if (emailVerification !== state) return;
      logAuthStep('verify-email-token-error', { source: trigger, code: error?.code, online: isOnline() });
      setVerifyEmailMessage('error', 'Sign-in did not finish. Try again.');
      return;
    }
    if (emailVerification !== state) {
      hideSpinner();
      return;
    }
    stopEmailVerification();
    // completeSignIn hides the spinner when it is done.
    await completeSignIn(current, 'email-verified');
  } finally {
    state.checking = false;
    if (verifyEmailDoneBtn) verifyEmailDoneBtn.disabled = false;
  }
}

if (verifyEmailDoneBtn) {
  verifyEmailDoneBtn.addEventListener('click', (e) => {
    e.preventDefault();
    checkEmailVerified('button');
  });
}

if (verifyEmailResendBtn) {
  verifyEmailResendBtn.addEventListener('click', (e) => {
    e.preventDefault();
    setVerifyEmailMessage(null, '');
    sendVerificationEmail('button');
  });
}

if (verifyEmailSignOut) {
  verifyEmailSignOut.addEventListener('click', async (e) => {
    e.preventDefault();
    logAuthStep('verify-email-switch-account');
    logAnalyticsEvent('email_verification_switch_account');
    stopEmailVerification();
    try {
      await signOut(auth);
    } catch (error) {
      console.error('Error signing out:', error);
    }
    navigateToView('signin');
  });
}

// Update the auth state listener
onAuthStateChanged(auth, async (user) => {
  logAuthStep('state-changed', { signedIn: !!user });
  if (user) {
    await completeSignIn(user, 'auth-state');
    return;
  }
  try {
    // User is signed out
    const hadCompletedSignIn = completedSignInUid !== null;
    authSessionGeneration++;
    stopEmailVerification();
    signInInFlight = null;
    completedSignInUid = null;
    cancelSignInTokenRetry();
    disarmSignInWatchdog();
    if (tokenRefreshInterval) clearInterval(tokenRefreshInterval);
    tokenRefreshInterval = null;
    updateAuthState(false, null);

    // Reset retry state
    retryCount = 0;

    // A sign-out Firebase did by itself (account deleted or disabled elsewhere,
    // token revoked) never went through performFullLogout, so main would keep
    // the account's token and recording. Main's reset is idempotent, so the
    // explicit sign-out sending it too is harmless.
    if (hadCompletedSignIn) {
      resetSummaryState({ signedOut: true });
      ipcRenderer.send('logout');
    }

    clearAuthForms();
    hideSpinner();
    navigateToView('signin');

    // Log sign out event
    logAnalyticsEvent('user_signed_out');
  } catch (error) {
    console.error("Auth state change error:", error);
    hideSpinner();
    navigateToView('signin');
  }
});

// Helper function to get user-friendly error messages
function getErrorMessage(error) {
  if (isLocalStorageUnavailableError(error)) {
    return getLocalStorageUnavailableUserMessage();
  }

  // Deadline exceeded (e.g. from backend) – show generic retry message
  const msg = (error.message || '').toLowerCase();
  if (msg.includes('deadline exceeded') || msg.includes('deadline-exceeded') || (error.code && String(error.code).toLowerCase().includes('deadline'))) {
    return 'Please try again.';
  }
  // Check for network-related errors first
  if (error.code?.includes('network') || error.message?.includes('network')) {
    return 'Network error. Please check your internet connection and try again.';
  }

  // Rejected by authBeforeUserCreated: the email already has an account (e.g. made with Google)
  if (msg.includes('already-exists') || msg.includes('already_exists')) {
    return 'An account with this email already exists. Sign in with Google or with your password instead.';
  }

  switch (error.code) {
    case 'auth/invalid-email':
      return 'Please enter a valid email address';
    case 'auth/user-disabled':
      return 'This account has been disabled';
    case 'auth/user-not-found':
      return 'No account found with this email';
    case 'auth/wrong-password':
      return 'Incorrect password';
    case 'auth/email-already-in-use':
      return 'An account with this email already exists';
    case 'auth/weak-password':
      return 'Password should be at least 6 characters';
    case 'auth/too-many-requests':
      return 'Too many attempts. Please try again later';
    // From the account email functions (accountSendPasswordResetEmail)
    case 'functions/resource-exhausted':
      return 'Too many emails asked for. Try again in an hour';
    case 'functions/invalid-argument':
      return 'Please enter a valid email address';
    case 'auth/network-request-failed':
      return 'Network error. Please check your connection';
    // Add additional error cases
    case 'auth/missing-email':
      return 'Please enter an email address';
    case 'auth/invalid-credential':
      return 'Invalid login credentials';
    case 'auth/account-exists-with-different-credential':
      return 'An account already exists with the same email but different sign-in credentials';
    case 'auth/operation-not-allowed':
      return 'This operation is not allowed';
    case 'auth/requires-recent-login':
      return 'Please sign in again before retrying this request';
    case 'auth/user-token-expired':
      return 'Your session has expired. Please sign in again';
    case 'auth/expired-action-code':
      return 'This link has expired. Please request a new one';
    case 'auth/invalid-action-code':
      return 'The link you used is invalid or has already been used';
    case 'auth/popup-blocked':
      return 'Sign-in popup was blocked by your browser';
    case 'auth/popup-closed-by-user':
      return 'Sign-in window was closed before completing the process';
    case 'auth/unauthorized-domain':
      return 'This domain is not authorized for this operation';
    case 'auth/quota-exceeded':
      return 'Service quota exceeded. Please try again later';
    case 'auth/timeout':
      return 'The operation has timed out. Please try again';
    case 'auth/web-storage-unsupported':
      return 'Local web storage is required but not supported by your browser';
    case 'auth/multi-factor-auth-required':
      return 'Additional verification required';
    case 'auth/invalid-verification-code':
      return 'Invalid or expired code. Please try again.';
    default:
      return `An error occurred: ${error.message}`;
  }
}

function handleMfaRequired(error) {
  try {
    mfaResolver = getMultiFactorResolver(auth, error);
    const hints = mfaResolver.hints || [];
    const totpIndex = hints.findIndex(h => h.factorId === TotpMultiFactorGenerator.FACTOR_ID);
    if (totpIndex === -1) {
      mfaResolver = null;
      hideSpinner();
      showBanner('Verification method not supported in this app. Please sign in on the web.', { title: 'Sign In', sticky: true });
      if (typeof navigateToView === 'function') navigateToView('signin');
      return;
    }
    mfaSelectedHintIndex = totpIndex;
    hideSpinner();
    if (typeof navigateToView === 'function') navigateToView('mfa');
    const codeInput = document.getElementById('mfaCodeInput');
    const mfaError = document.getElementById('mfaError');
    if (codeInput) { codeInput.value = ''; codeInput.focus(); }
    if (mfaError) { mfaError.textContent = ''; mfaError.classList.add('hidden'); }
  } catch (err) {
    console.error('MFA setup error:', err);
    mfaResolver = null;
    hideSpinner();
    showBanner(getErrorMessage(error), { title: 'Sign In Error', sticky: true });
    if (typeof navigateToView === 'function') navigateToView('signin');
  }
}

async function submitMfaCode(code) {
  if (!mfaResolver || !mfaResolver.hints || !mfaResolver.hints[mfaSelectedHintIndex]) return;
  const hint = mfaResolver.hints[mfaSelectedHintIndex];
  if (hint.factorId !== TotpMultiFactorGenerator.FACTOR_ID) return;
  const trimmed = (code || '').trim();
  if (!trimmed) {
    const mfaError = document.getElementById('mfaError');
    if (mfaError) { mfaError.textContent = 'Please enter the code from your authenticator app.'; mfaError.classList.remove('hidden'); }
    return;
  }
  showSpinner();
  armSignInWatchdog('mfa');
  const mfaError = document.getElementById('mfaError');
  if (mfaError) { mfaError.textContent = ''; mfaError.classList.add('hidden'); }
  let userCredential;
  try {
    const assertion = TotpMultiFactorGenerator.assertionForSignIn(hint.uid, trimmed);
    userCredential = await mfaResolver.resolveSignIn(assertion);
    mfaResolver = null;
    logAnalyticsEvent('mfa_sign_in_success', { factor: 'totp' });
    logAuthStep('sign-in-resolved', { method: 'mfa' });
  } catch (err) {
    mfaResolver = null;
    disarmSignInWatchdog();
    hideSpinner();
    logAuthStep('sign-in-error', { method: 'mfa', code: err?.code });
    if (typeof navigateToView === 'function') navigateToView('signin');
    logAnalyticsEvent('mfa_sign_in_error', { error_code: err.code, error_message: err.message });
    showBanner(getErrorMessage(err), { title: 'Verification Failed', sticky: false });
    return;
  }
  await completeSignIn(userCredential.user, 'mfa');
}

function cancelMfa() {
  mfaResolver = null;
  if (typeof navigateToView === 'function') navigateToView('signin');
}

// Firebase (with email enumeration protection) answers "no account with this
// email" and "wrong password" with the same code, so a new user who types on the
// sign-in screen first gets this. It is shown under the form with the way out,
// not as an error banner.
const NO_MATCH_CODES = new Set([
  'auth/invalid-credential',
  'auth/invalid-login-credentials',
  'auth/user-not-found',
  'auth/wrong-password'
]);

function setSignInNoMatch(visible) {
  const note = document.getElementById('signInNoMatch');
  if (note) note.classList.toggle('hidden', !visible);
}

// The address typed on one auth screen follows to the next, unless that one
// already has its own.
function carryEmail(fromId, toId) {
  const from = document.getElementById(fromId);
  const to = document.getElementById(toId);
  if (from && to && from.value && !to.value) to.value = from.value;
}

function setSignInStepNote(text) {
  const note = document.getElementById('signInStepNote');
  if (!note) return;
  note.textContent = text || '';
  note.classList.toggle('hidden', !text);
}

// Leaving an auth screen takes its error with it.
function leaveAuthScreen() {
  signInLookupId += 1;
  setSignInNoMatch(false);
  setSignInStepNote(null);
  try { hideBanner(); } catch (_) {}
}

// Email-first sign-in. 'email': only the address, and Continue. 'password':
// the address is fixed and the password asked for. `signInMethod` is what the
// backend said the address signs in with ('password'), or null when it could
// not say, which brings back Firebase's "no account or wrong password".
let signInStep = 'email';
let signInMethod = null;
// Which address lookup may still act: leaving the screen, going back to the
// address or editing it makes a pending answer stale.
let signInLookupId = 0;

function showSignInStep(step, method = null) {
  signInLookupId += 1;
  signInStep = step;
  signInMethod = method;
  const asksPassword = step === 'password';
  const emailInput = document.getElementById('signInEmail');
  const passwordInput = document.getElementById('signInPassword');
  const passwordField = document.getElementById('signInPasswordField');
  const submit = document.getElementById('signInSubmit');
  const changeEmail = document.getElementById('signInChangeEmail');
  signInForm.dataset.step = step;
  if (passwordField) passwordField.classList.toggle('hidden', !asksPassword);
  // A hidden required field would block the form: disabled, it is skipped.
  if (passwordInput) {
    passwordInput.disabled = !asksPassword;
    if (!asksPassword) passwordInput.value = '';
  }
  if (emailInput) emailInput.readOnly = asksPassword;
  if (submit) {
    submit.disabled = false;
    submit.textContent = asksPassword ? 'Log in' : 'Continue';
  }
  if (changeEmail) changeEmail.classList.toggle('hidden', !asksPassword);
  setSignInNoMatch(false);
  setSignInStepNote(null);
}

// Back to the address alone, keeping what was typed.
function resetSignInToEmail() {
  showSignInStep('email');
}

// "No account for this email yet": only when the backend said so.
function setSignUpIntro(visible) {
  const intro = document.getElementById('signUpIntro');
  if (intro) intro.classList.toggle('hidden', !visible);
}

// Signed out (sign-out, a deleted account, an expired session): the auth
// screens start empty, never with the last address and password still typed.
// A sign-in that needed a second factor or went through sign-up never cleared
// them otherwise.
function clearAuthForms() {
  ['signInEmail', 'signInPassword', 'signUpEmail', 'signUpPassword', 'resetEmail', 'mfaCodeInput'].forEach((id) => {
    const input = document.getElementById(id);
    if (input) input.value = '';
  });
  // A password shown with the eye button is hidden again for the next person.
  ['signInPassword', 'signUpPassword'].forEach((id) => {
    const input = document.getElementById(id);
    if (input) input.setAttribute('type', 'password');
  });
  setSignUpIntro(false);
  resetSignInToEmail();
}

['signInEmail', 'signInPassword'].forEach((id) => {
  const input = document.getElementById(id);
  if (input) input.addEventListener('input', () => {
    if (id === 'signInEmail') signInLookupId += 1;
    setSignInNoMatch(false);
    if (signInStep === 'email') setSignInStepNote(null);
  });
});

const signInChangeEmail = document.getElementById('signInChangeEmail');
if (signInChangeEmail) {
  signInChangeEmail.addEventListener('click', (e) => {
    e.preventDefault();
    resetSignInToEmail();
    const emailInput = document.getElementById('signInEmail');
    if (emailInput) emailInput.focus();
  });
}

// Continue on the address: what comes next depends on what it signs in with.
async function continueWithEmail() {
  const emailInput = document.getElementById('signInEmail');
  const email = (emailInput.value || '').trim();
  if (!email) return;
  const submit = document.getElementById('signInSubmit');
  if (submit) {
    submit.disabled = true;
    submit.textContent = 'Checking…';
  }
  const lookupId = ++signInLookupId;
  const method = await lookupSignInMethod(email);
  logAuthStep('sign-in-method', { method: method || 'unknown' });
  if (submit && signInStep === 'email') {
    submit.disabled = false;
    submit.textContent = 'Continue';
  }
  // The person moved on while we asked (another screen, another address,
  // Google sign-in): this answer is no longer theirs to act on.
  const stale = lookupId !== signInLookupId
    || getCurrentView() !== 'signin'
    || googleSignInState !== 'idle'
    || isAuthenticated()
    || (emailInput.value || '').trim() !== email;
  if (stale) return;
  if (method === 'none') {
    // No account yet: create it with this address.
    leaveAuthScreen();
    setSignUpIntro(true);
    document.getElementById('signUpEmail').value = email;
    document.getElementById('signUpPassword').value = '';
    navigateToView('signup');
    const password = document.getElementById('signUpPassword');
    if (password) password.focus();
    return;
  }
  if (method === 'google') {
    setSignInStepNote('This email signs in with Google. Use Sign in with Google above.');
    const google = document.getElementById('googleSignInBtn');
    if (google) google.focus();
    return;
  }
  showSignInStep('password', method);
  const password = document.getElementById('signInPassword');
  if (password) password.focus();
}

// Handle sign-in form submission
signInForm.addEventListener("submit", (e) => {
    e.preventDefault();
    if (signInStep === 'email') {
      void continueWithEmail();
      return;
    }
    const email = document.getElementById("signInEmail").value;
    const password = document.getElementById("signInPassword").value;

    setSignInNoMatch(false);
    setSignInStepNote(null);
    showSpinner();
    logAuthStep('sign-in-started', { method: 'password', online: isOnline() });
    armSignInWatchdog('password');
    signInWithEmailAndPassword(auth, email, password)
      .then((userCredential) => {
        // Delay clearing input fields to give password managers time to save
        setTimeout(() => {
          document.getElementById("signInEmail").value = "";
          document.getElementById("signInPassword").value = "";
          // The next sign-in (after a sign-out) starts from the address again.
          resetSignInToEmail();
        }, 1000);
        logAuthStep('sign-in-resolved', { method: 'password' });
        return completeSignIn(userCredential.user, 'password');
      })
      .catch((error) => {
        disarmSignInWatchdog();
        logAuthStep('sign-in-error', { method: 'password', code: error?.code });
        if (error.code === 'auth/multi-factor-auth-required') {
          handleMfaRequired(error);
          return;
        }
        hideSpinner();
        logAnalyticsEvent('sign_in_error', {
          error_code: error.code,
          error_message: error.message
        });
        if (NO_MATCH_CODES.has(error.code)) {
          // The backend said this address has a password: it is the password.
          if (signInMethod === 'password') setSignInStepNote('Wrong password. Try again, or reset it below.');
          else setSignInNoMatch(true);
          return;
        }
        showBanner(getErrorMessage(error), { title: 'Sign In Error', sticky: true });
      });
  });

  // MFA challenge form
  const mfaVerifyBtn = document.getElementById('mfaVerifyBtn');
  const mfaCancelBtn = document.getElementById('mfaCancelBtn');
  const mfaCodeInput = document.getElementById('mfaCodeInput');
  const mfaForm = document.getElementById('mfaForm');
  if (mfaForm) {
    mfaForm.addEventListener('submit', (e) => {
      e.preventDefault();
      submitMfaCode(mfaCodeInput ? mfaCodeInput.value : '');
    });
  }
  if (mfaVerifyBtn) mfaVerifyBtn.addEventListener('click', () => submitMfaCode(mfaCodeInput ? mfaCodeInput.value : ''));
  if (mfaCancelBtn) mfaCancelBtn.addEventListener('click', cancelMfa);
  
  // Handle sign-up form submission
  signUpForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const email = document.getElementById("signUpEmail").value;
    const password = document.getElementById("signUpPassword").value;

    // A Google sign-in finishing in the browser creates an account for the same email.
    // Creating a second one with a password here leaves the user with two accounts.
    if (googleSignInState !== 'idle') {
      showBanner('Google sign-in is still open in your browser. Finish it there, or cancel it on the sign-in page before signing up with email.', { title: 'Google Sign In', sticky: true });
      return;
    }

    showSpinner();
    createUserWithEmailAndPassword(auth, email, password)
      .then((userCredential) => {
        // Delay clearing input fields to give password managers time to save
        setTimeout(() => {
          document.getElementById("signUpEmail").value = "";
          document.getElementById("signUpPassword").value = "";
        }, 1000);
      })
      .catch((error) => {
        hideSpinner();
        logAnalyticsEvent('sign_up_error', {
          error_code: error.code,
          error_message: error.message
        });
        showBanner(getErrorMessage(error), { title: 'Sign Up Error', sticky: true });
      });
  });
  
  // Handle password reset form submission
  resetForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const email = document.getElementById("resetEmail").value;
    
    showSpinner();
    sendPasswordReset(email)
      .then(() => {
        // Clear input field
        document.getElementById("resetEmail").value = "";
        hideSpinner();
        logAnalyticsEvent('password_reset_email_sent');
        showBanner("Password reset email sent. Check your inbox.", { title: 'Email Sent' });
        // Through the navigator, so the app knows sign-in is showing again.
        resetSignInToEmail();
        navigateToView('signin');
      })
      .catch((error) => {
        hideSpinner();
        logAnalyticsEvent('password_reset_error', {
          error_code: error.code,
          error_message: error.message
        });
        showBanner(getErrorMessage(error), { title: 'Password Reset Error', sticky: true });
      });
  });
  
  // From "no account, or wrong password" (the backend could not say which):
  // sign up with exactly what was typed, so one more click creates the account.
  const signInCreateAccount = document.getElementById('signInCreateAccount');
  if (signInCreateAccount) {
    signInCreateAccount.addEventListener('click', (e) => {
      e.preventDefault();
      leaveAuthScreen();
      document.getElementById('signUpEmail').value = document.getElementById('signInEmail').value;
      document.getElementById('signUpPassword').value = document.getElementById('signInPassword').value;
      setSignUpIntro(false);
      navigateToView('signup');
      const submit = signUpForm.querySelector('button[type="submit"]');
      if (submit) submit.focus();
    });
  }

  // "Use a different email" on the sign-up screen: back to the address.
  backToSignIn.addEventListener("click", (e) => {
    e.preventDefault();
    leaveAuthScreen();
    const signInEmail = document.getElementById('signInEmail');
    signInEmail.value = document.getElementById('signUpEmail').value;
    resetSignInToEmail();
    navigateToView('signin');
    signInEmail.focus();
  });

  // Toggle to show the password reset view
  showResetPassword.addEventListener("click", (e) => {
    e.preventDefault();
    leaveAuthScreen();
    carryEmail('signInEmail', 'resetEmail');
    navigateToView('reset');
  });

  // Toggle password visibility helpers
  function wirePasswordToggle(buttonElementId, inputElementId) {
    try {
      const btn = document.getElementById(buttonElementId);
      const input = document.getElementById(inputElementId);
      if (!btn || !input) return;
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const isPassword = input.getAttribute('type') === 'password';
        input.setAttribute('type', isPassword ? 'text' : 'password');
      });
    } catch (_) {}
  }

  // Wire up show/hide for auth forms
  wirePasswordToggle('toggleSignInPasswordBtn', 'signInPassword');
  wirePasswordToggle('toggleSignUpPasswordBtn', 'signUpPassword');

  function setGoogleSignInState(state) {
    googleSignInState = state;
    const isBusy = state !== 'idle';
    googleSignInBtn.disabled = isBusy;
    googleSignInLabel.textContent = GOOGLE_SIGN_IN_LABELS[state];
    googleSignInIcon.classList.toggle('hidden', isBusy);
    googleSignInSpinner.classList.toggle('hidden', !isBusy);
    googleSignInPending.classList.toggle('hidden', !isBusy);
    googleSignInHint.classList.toggle('hidden', state !== 'waiting');
    googleSignInReopen.classList.toggle('hidden', state !== 'waiting');
    const signUpSubmitBtn = signUpForm.querySelector('button[type="submit"]');
    if (signUpSubmitBtn) signUpSubmitBtn.disabled = isBusy;
  }

  function failGoogleSignIn(message) {
    setGoogleSignInState('idle');
    showBanner(message, { title: 'Google Sign In', sticky: true });
  }

  async function openGoogleSignIn() {
    setGoogleSignInState('opening');
    let result;
    try {
      result = await ipcRenderer.invoke('auth:google-signin', { requestCalendar: false });
    } catch (error) {
      console.error('Google Sign In error:', error);
      logAnalyticsEvent('google_sign_in_error', {
        error_code: error.code,
        error_message: error.message
      });
      failGoogleSignIn(`Failed to start Google Sign In: ${error.message}`);
      return;
    }
    if (googleSignInState !== 'opening') return;
    if (!result || result.success === false || !result.url) {
      const reason = result && result.error ? result.error : 'Unknown error';
      console.error('Google Sign In main-process error:', reason);
      failGoogleSignIn(`Failed to start Google Sign In: ${reason}`);
      return;
    }

    const opened = await window.electronAPI.invoke('open-external', result.url)
      .catch((error) => ({ success: false, error: error.message }));
    if (googleSignInState !== 'opening') return;
    if (!opened || opened.success === false) {
      console.error('open-external failed:', opened && opened.error);
      failGoogleSignIn('Failed to open browser for Google Sign In.');
      return;
    }
    setGoogleSignInState('waiting');
  }

  function cancelGoogleSignIn() {
    if (googleSignInState === 'idle') return Promise.resolve();
    setGoogleSignInState('idle');
    logAnalyticsEvent('google_sign_in_cancelled');
    return ipcRenderer.invoke('auth:google-signin-cancel').catch(() => {});
  }

  function prefetchGoogleSignInUrl() {
    if (googleSignInState !== 'idle' || isAuthenticated() || getCurrentView() !== 'signin') return;
    ipcRenderer.invoke('auth:google-signin-prefetch').catch(() => {});
  }

  window.addEventListener('focus', prefetchGoogleSignInUrl);

  // Handle Google Sign In/Up (single button for both)
  googleSignInBtn.addEventListener("click", (e) => {
    e.preventDefault();
    openGoogleSignIn();
  });

  googleSignInReopen.addEventListener("click", (e) => {
    e.preventDefault();
    openGoogleSignIn();
  });

  googleSignInCancel.addEventListener("click", (e) => {
    e.preventDefault();
    cancelGoogleSignIn().then(prefetchGoogleSignInUrl);
  });

  // Handle custom token from main process
  ipcRenderer.on('firebase-custom-token', (token) => {
    ipcRenderer.send('focus-app-window');
    setGoogleSignInState('idle');
    showSpinner();
    logAuthStep('sign-in-started', { method: 'google', online: isOnline() });
    armSignInWatchdog('google');
    signInWithCustomToken(auth, token)
      .then((userCredential) => {
        logAnalyticsEvent('google_sign_in_success');
        logAuthStep('sign-in-resolved', { method: 'google' });
        return completeSignIn(userCredential.user, 'google');
      })
      .catch((error) => {
        disarmSignInWatchdog();
        logAuthStep('sign-in-error', { method: 'google', code: error?.code });
        if (error.code === 'auth/multi-factor-auth-required') {
          handleMfaRequired(error);
          return;
        }
        logAnalyticsEvent('google_sign_in_token_error', {
          error_code: error.code,
          error_message: error.message
        });
        showBanner('Failed to complete Google Sign In. Please try again.', { title: 'Google Sign In', sticky: true });
        console.error("Firebase custom token sign-in error:", error);
        hideSpinner();
        // Stop the auth server on error too
        ipcRenderer.invoke('auth:google-signin-cancel');
      });
  });
  
  // Toggle to go back to the sign-in view from the password reset view
  backToSignInFromReset.addEventListener("click", (e) => {
    e.preventDefault();
    leaveAuthScreen();
    navigateToView('signin');
  });
  
  // Helper function for complete logout cleanup
  async function performFullLogout() {
    try {
      // Reset retry count on logout
      retryCount = 0;
      
      // Log logout event
      if (auth.currentUser) {
        logAnalyticsEvent('user_logout', {
          user_id: auth.currentUser.uid,
          method: 'explicit_logout'
        });
      }
    
      // Clear Firebase auth state
      await signOut(auth);
  
      // Clear any Firebase specific storage
      const firebaseLocalStorageKeys = Object.keys(window.localStorage)
        .filter(key => key.startsWith('firebase:'));
      firebaseLocalStorageKeys.forEach(key => window.localStorage.removeItem(key));
  
      // Reset application state
      updateAuthState(false, null);
  
      // Reset the UI state. A Finish day pause is not undone here: main drops
      // it on 'logout', and undoing it first could restart recording.
      resetSummaryState({ signedOut: true });
  
      // Notify main process
      ipcRenderer.send('logout');

      hideSpinner();
      navigateToView('signin');
  
    } catch (error) {
      console.error('Error during logout:', error);
      hideSpinner();
      showBanner(`Error signing out: ${error.message}`, { title: 'Sign Out Error', sticky: true });
    }
  }

  export { initializeAuth, userIdToken, refreshAuthToken, performFullLogout, prefetchGoogleSignInUrl, isAwaitingEmailVerification };
