const log = require('electron-log');
const { uidFromIdToken } = require('./onboardingHold');

// A failed capture upload is kept and sent again instead of leaving a gap in
// the timeline. Memory only: raw captures never touch disk. Bounded so an
// outage cannot pile up screenshots: a few cycles, for half an hour.
const MAX_QUEUED = 3;
const MAX_AGE_MS = 30 * 60 * 1000;
const BASE_DELAY_MS = 30 * 1000;
const MAX_DELAY_MS = 5 * 60 * 1000;

/**
 * One line that says why a send failed. node-fetch builds its message from the
 * underlying error's, which is empty for Node's dual-stack AggregateError
 * ("reason: "); the error code survives, so it is logged first.
 */
function describeSendError(error, depth = 0) {
  if (!error || typeof error !== 'object') return String(error);
  const head = [error.name || 'Error', error.code, error.erroredSysCall || error.syscall]
    .filter(Boolean)
    .join(' ');
  let text = `${head}: ${error.message || '(no message)'}`;
  const nested = Array.isArray(error.errors) ? error.errors : null;
  if (nested && nested.length) {
    text += ` [${nested.map((e) => [e?.code || e?.name, e?.address && `${e.address}:${e.port}`].filter(Boolean).join(' ')).join(', ')}]`;
  }
  if (error.cause && depth < 2) {
    text += ` (cause: ${describeSendError(error.cause, depth + 1)})`;
  }
  return text;
}

/**
 * @param {object} opts
 * @param {(payload: object, idToken: string) => Promise<'sent'|'retry'|'drop'>} opts.send
 * @param {() => string|null} opts.getIdToken
 */
function createUploadRetryQueue({
  send,
  getIdToken,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  maxQueued = MAX_QUEUED,
  maxAgeMs = MAX_AGE_MS
}) {
  const queue = [];
  let timer = null;
  let expiryTimer = null;
  let flushing = null;
  let failedFlushes = 0;

  function prune() {
    const cutoff = now() - maxAgeMs;
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].capturedAt > cutoff) continue;
      const [dropped] = queue.splice(i, 1);
      log.warn(`[uploadRetry] Giving up on capture from ${new Date(dropped.capturedAt).toISOString()} after ${dropped.attempts} attempt(s)`);
    }
    scheduleExpiry();
  }

  /** Drops expired captures on time, even while a retry is waiting on the network. */
  function scheduleExpiry() {
    if (expiryTimer) clearTimer(expiryTimer);
    expiryTimer = null;
    if (!queue.length) return;
    const oldest = Math.min(...queue.map((entry) => entry.capturedAt));
    expiryTimer = setTimer(() => {
      expiryTimer = null;
      prune();
    }, Math.max(0, oldest + maxAgeMs - now()));
    expiryTimer?.unref?.();
  }

  function remove(entry) {
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
  }

  function schedule() {
    if (timer) clearTimer(timer);
    timer = null;
    if (!queue.length) return;
    const delay = Math.min(BASE_DELAY_MS * 2 ** failedFlushes, MAX_DELAY_MS);
    timer = setTimer(() => {
      timer = null;
      flush().catch((error) => log.warn('[uploadRetry] flush failed:', describeSendError(error)));
    }, delay);
    timer?.unref?.();
  }

  /** Keeps a payload whose upload failed. Client telemetry is re-queued on its own, so it is not resent here. */
  function enqueue(payload, idToken) {
    const uid = uidFromIdToken(idToken);
    if (!payload || !uid) return false;
    const { clientTelemetry: _telemetry, ...rest } = payload;
    queue.push({ payload: rest, uid, capturedAt: rest.timestamp || now(), attempts: 1 });
    while (queue.length > maxQueued) {
      const dropped = queue.shift();
      log.warn(`[uploadRetry] Queue full; dropping capture from ${new Date(dropped.capturedAt).toISOString()}`);
    }
    prune();
    log.info(`[uploadRetry] Queued failed capture for retry (${queue.length} queued)`);
    // Keep a pending retry deadline; pushing it back on every new failure could starve retries.
    if (!flushing && !timer) schedule();
    return true;
  }

  async function runFlush() {
    prune();
    while (queue.length) {
      const idToken = getIdToken();
      if (!idToken) break;
      const entry = queue[0];
      if (uidFromIdToken(idToken) !== entry.uid) {
        // Another account signed in; its captures must never land there.
        remove(entry);
        log.warn('[uploadRetry] Dropping queued capture from a different account');
        continue;
      }
      entry.attempts += 1;
      let outcome;
      try {
        outcome = await send(entry.payload, idToken);
      } catch (error) {
        log.warn('[uploadRetry] Retry threw:', describeSendError(error));
        outcome = 'retry';
      }
      if (outcome === 'retry') break;
      // By identity: the queue may have changed while the upload was in flight.
      remove(entry);
      if (outcome === 'sent') {
        log.info(`[uploadRetry] Sent capture from ${new Date(entry.capturedAt).toISOString()} on attempt ${entry.attempts}`);
      } else {
        log.warn(`[uploadRetry] Server rejected capture from ${new Date(entry.capturedAt).toISOString()}; dropping it`);
      }
      failedFlushes = 0;
      prune();
    }
    if (queue.length) failedFlushes += 1;
  }

  /** Sends what is queued, oldest first; stops at the first transient failure. Never runs twice at once. */
  function flush() {
    if (flushing) return flushing;
    if (!queue.length) return Promise.resolve();
    if (timer) clearTimer(timer);
    timer = null;
    flushing = runFlush().finally(() => {
      flushing = null;
      schedule();
    });
    return flushing;
  }

  function clear() {
    if (timer) clearTimer(timer);
    if (expiryTimer) clearTimer(expiryTimer);
    timer = null;
    expiryTimer = null;
    queue.length = 0;
    failedFlushes = 0;
  }

  return { enqueue, flush, clear, size: () => queue.length };
}

module.exports = { createUploadRetryQueue, describeSendError, MAX_QUEUED, MAX_AGE_MS };
