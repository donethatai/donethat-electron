// The emails that confirm an address and reset a password. The backend sends
// them through Postmark (accountSendVerificationEmail,
// accountSendPasswordResetEmail), so they look like every other DoneThat email
// and link to the web app's /auth/action page. When the backend cannot send,
// Firebase's own email goes out instead (shouldUseFirebaseEmail).

const { httpsCallable } = require('firebase/functions');
const { sendEmailVerification, sendPasswordResetEmail } = require('firebase/auth');
const { auth, functions } = require('./firebase.js');
const { shouldUseFirebaseEmail } = require('./email-verification.js');

const sendVerificationFn = httpsCallable(functions, 'accountSendVerificationEmail');
const sendPasswordResetFn = httpsCallable(functions, 'accountSendPasswordResetEmail');
const signInMethodFn = httpsCallable(functions, 'accountSignInMethod');

const SIGN_IN_METHODS = new Set(['password', 'google', 'none']);

// What an address signs in with, for the email-first sign-in: 'password',
// 'google' or 'none' (no account yet). null when the backend could not say
// (offline, too many tries, a backend without the function), and sign-in then
// asks for the password as before.
async function lookupSignInMethod(email) {
  try {
    const result = await signInMethodFn({ email });
    const method = result && result.data ? result.data.method : null;
    return SIGN_IN_METHODS.has(method) ? method : null;
  } catch (_) {
    return null;
  }
}

// Emails the signed-in user a link that confirms their address.
async function sendVerificationEmailToSelf(user) {
  try {
    await sendVerificationFn();
  } catch (error) {
    if (!shouldUseFirebaseEmail(error)) throw error;
    await sendEmailVerification(user);
  }
}

// Emails a link to choose a new password. Resolves the same whether or not an
// account has the address.
async function sendPasswordReset(email) {
  try {
    await sendPasswordResetFn({ email });
  } catch (error) {
    if (!shouldUseFirebaseEmail(error)) throw error;
    await sendPasswordResetEmail(auth, email);
  }
}

module.exports = { sendVerificationEmailToSelf, sendPasswordReset, lookupSignInMethod };
