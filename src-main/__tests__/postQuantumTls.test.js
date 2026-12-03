const tls = require('tls');
const { enablePostQuantumTls, KEY_EXCHANGE_GROUPS } = require('../postQuantumTls');

describe('enablePostQuantumTls', () => {
  const original = tls.DEFAULT_ECDH_CURVE;
  afterEach(() => {
    tls.DEFAULT_ECDH_CURVE = original;
  });

  test('offers the ML-KEM hybrid first, with classical fallbacks', () => {
    expect(enablePostQuantumTls()).toBe(KEY_EXCHANGE_GROUPS);
    expect(tls.DEFAULT_ECDH_CURVE.split(':')).toEqual(['X25519MLKEM768', 'X25519', 'P-256', 'P-384']);
  });
});
