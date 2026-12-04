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

module.exports = { sendVerificationEmailToSelf, sendPasswordReset };
