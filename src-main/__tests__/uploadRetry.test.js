const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
jest.mock('electron-log', () => mockLog)

const { createUploadRetryQueue, describeSendError } = require('../uploadRetry')

function token(uid) {
  const body = Buffer.from(JSON.stringify({ user_id: uid })).toString('base64url')
  return `h.${body}.s`
}

function makeQueue({ outcomes = [], currentToken = token('alice'), clock } = {}) {
  const sent = []
  const timers = []
  let now = clock ?? 1_000_000
  let idToken = currentToken
  const queue = createUploadRetryQueue({
    send: jest.fn(async (payload) => {
      sent.push(payload)
      return outcomes.length ? outcomes.shift() : 'sent'
    }),
    getIdToken: () => idToken,
    now: () => now,
    setTimer: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t },
    clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1) }
  })
  return {
    queue,
    sent,
    timers,
    advance: (ms) => { now += ms },
    setToken: (t) => { idToken = t }
  }
}

beforeEach(() => jest.clearAllMocks())

describe('upload retry queue', () => {
  test('a failed capture is resent with its original timestamp and without client telemetry', async () => {
    const { queue, sent } = makeQueue()
    queue.enqueue({ timestamp: 1_000_000, screenshots: ['a'], clientTelemetry: { x: 1 } }, token('alice'))
    await queue.flush()
    expect(sent).toEqual([{ timestamp: 1_000_000, screenshots: ['a'] }])
    expect(queue.size()).toBe(0)
  })

  test('keeps at most three captures, dropping the oldest', async () => {
    const { queue, sent } = makeQueue()
    for (let i = 1; i <= 4; i++) queue.enqueue({ timestamp: 1_000_000 + i }, token('alice'))
    expect(queue.size()).toBe(3)
    await queue.flush()
    expect(sent.map((p) => p.timestamp)).toEqual([1_000_002, 1_000_003, 1_000_004])
  })

  test('stops at the first transient failure and backs off', async () => {
    const { queue, sent, timers } = makeQueue({ outcomes: ['retry', 'retry'] })
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    queue.enqueue({ timestamp: 1_000_001 }, token('alice'))
    const retryDelays = () => timers.map((t) => t.delay).filter((d) => d < 30 * 60 * 1000)
    expect(retryDelays()).toEqual([30_000])
    await queue.flush()
    expect(sent).toHaveLength(1)
    expect(queue.size()).toBe(2)
    expect(retryDelays()).toEqual([60_000])
    await queue.flush()
    expect(retryDelays()).toEqual([120_000])
  })

  test('a new failed capture does not push back a pending retry', async () => {
    const { queue, timers } = makeQueue({ outcomes: ['retry', 'retry'] })
    const retryTimers = () => timers.filter((t) => t.delay < 30 * 60 * 1000)
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    await queue.flush()
    await queue.flush()
    const pending = retryTimers()
    expect(pending.map((t) => t.delay)).toEqual([120_000])
    queue.enqueue({ timestamp: 1_000_001 }, token('alice'))
    queue.enqueue({ timestamp: 1_000_002 }, token('alice'))
    expect(retryTimers()).toEqual(pending)
  })

  test('drops a capture the server rejects for good', async () => {
    const { queue } = makeQueue({ outcomes: ['drop'] })
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    await queue.flush()
    expect(queue.size()).toBe(0)
  })

  test('gives up on captures older than 30 minutes', async () => {
    const { queue, sent, advance } = makeQueue()
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    advance(31 * 60 * 1000)
    await queue.flush()
    expect(sent).toHaveLength(0)
    expect(queue.size()).toBe(0)
  })

  test('drops a capture at 30 minutes even while its retry is still in flight', async () => {
    const timers = []
    let now = 1_000_000
    let release
    const queue = createUploadRetryQueue({
      send: () => new Promise((resolve) => { release = resolve }),
      getIdToken: () => token('alice'),
      now: () => now,
      setTimer: (fn, delay) => { const t = { fn, delay }; timers.push(t); return t },
      clearTimer: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1) }
    })
    queue.enqueue({ timestamp: now }, token('alice'))
    const expiry = timers.find((t) => t.delay === 30 * 60 * 1000)
    expect(expiry).toBeDefined()
    const flushing = queue.flush()
    now += 30 * 60 * 1000
    expiry.fn()
    expect(queue.size()).toBe(0)
    release('retry')
    await flushing
    expect(queue.size()).toBe(0)
  })

  test('a capture evicted while the oldest is uploading does not take a later one with it', async () => {
    const sent = []
    let release
    const queue = createUploadRetryQueue({
      send: (payload) => {
        sent.push(payload.timestamp)
        if (payload.timestamp !== 1_000_001) return Promise.resolve('sent')
        return new Promise((resolve) => { release = resolve })
      },
      getIdToken: () => token('alice'),
      now: () => 1_000_000,
      setTimer: () => ({}),
      clearTimer: () => {}
    })
    for (let i = 1; i <= 3; i++) queue.enqueue({ timestamp: 1_000_000 + i }, token('alice'))
    const flushing = queue.flush()
    queue.enqueue({ timestamp: 1_000_004 }, token('alice'))
    release('sent')
    await flushing
    expect(sent).toEqual([1_000_001, 1_000_002, 1_000_003, 1_000_004])
    expect(queue.size()).toBe(0)
  })

  test('never sends a capture to another account', async () => {
    const { queue, sent, setToken } = makeQueue()
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    setToken(token('bob'))
    await queue.flush()
    expect(sent).toHaveLength(0)
    expect(queue.size()).toBe(0)
  })

  test('waits while signed out', async () => {
    const { queue, sent, setToken } = makeQueue()
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    setToken(null)
    await queue.flush()
    expect(sent).toHaveLength(0)
    expect(queue.size()).toBe(1)
  })

  test('one flush at a time', async () => {
    const { queue, sent } = makeQueue()
    queue.enqueue({ timestamp: 1_000_000 }, token('alice'))
    await Promise.all([queue.flush(), queue.flush()])
    expect(sent).toHaveLength(1)
  })
})

describe('describeSendError', () => {
  test('names the code when the message is empty (dual-stack AggregateError via node-fetch)', () => {
    const error = Object.assign(new Error('request to https://x/captureScreenshot failed, reason: '), {
      name: 'FetchError', type: 'system', code: 'ETIMEDOUT', errno: 'ETIMEDOUT'
    })
    expect(describeSendError(error)).toBe('FetchError ETIMEDOUT: request to https://x/captureScreenshot failed, reason: ')
  })

  test('lists the individual connection errors of an AggregateError', () => {
    const v4 = Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT', address: '1.2.3.4', port: 443 })
    const v6 = Object.assign(new Error('connect ENETUNREACH ::1:443'), { code: 'ENETUNREACH', address: '::1', port: 443 })
    const error = Object.assign(new AggregateError([v4, v6], ''), { code: 'ETIMEDOUT' })
    expect(describeSendError(error)).toBe('AggregateError ETIMEDOUT: (no message) [ETIMEDOUT 1.2.3.4:443, ENETUNREACH ::1:443]')
  })
})
