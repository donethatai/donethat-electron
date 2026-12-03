const tls = require('tls');

// Key exchange groups for TLS connections made by the main process (fetch,
// https, SDKs). Electron's Node uses BoringSSL, whose default is plain X25519
// even when the server offers the post-quantum hybrid. Chromium (renderer,
// webviews, electron-updater) already offers X25519MLKEM768 by itself.
// Hybrid first; classical groups stay as fallbacks for servers without ML-KEM.
const KEY_EXCHANGE_GROUPS = 'X25519MLKEM768:X25519:P-256:P-384';

/**
 * Offer the post-quantum hybrid key exchange on every TLS connection the main
 * process opens. Call before anything creates a TLS connection.
 * @returns {string} the groups in effect
 */
function enablePostQuantumTls() {
  tls.DEFAULT_ECDH_CURVE = KEY_EXCHANGE_GROUPS;
  return tls.DEFAULT_ECDH_CURVE;
}

module.exports = { enablePostQuantumTls, KEY_EXCHANGE_GROUPS };
