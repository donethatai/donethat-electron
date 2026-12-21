/**
 * A cloud upload that fails on the network keeps its capture and sends it again
 * later instead of leaving a gap. Drives the real send path with fetch mocked.
 */

const mockFetch = jest.fn()

function token(uid) {
  return `h.${Buffer.from(JSON.stringify({ user_id: uid })).toString('base64url')}.s`
}

function networkError() {
  return Object.assign(new Error('request to https://x failed, reason: '), { name: 'FetchError', code: 'ETIMEDOUT' })
}

function okResponse() {
  return { ok: true, status: 200, json: async () => ({ success: true }) }
}

function statusResponse(status, body = {}) {
  return { ok: false, status, json: async () => body }
}

describe('cloud upload retry', () => {
  let capture
  let log
  let mainWindow

  beforeEach(() => {
    jest.resetModules()
    mockFetch.mockReset()
    log = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
    jest.doMock('electron-log', () => log)
    jest.doMock('electron', () => ({
      ipcMain: { on: jest.fn(), handle: jest.fn() },
      powerMonitor: { getSystemIdleTime: () => 0, on: jest.fn() }
    }))
    jest.doMock('electron-store', () => ({
      __esModule: true,
      default: jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() }))
    }))
    jest.doMock('../imageDiff', () => ({ applyImageDiffBoundingBoxes: jest.fn() }))
    jest.doMock('../processLocal', () => ({
      isLocalProcessingAvailable: jest.fn(async () => false),
      getLocalProvider: jest.fn(async () => null),
      processDataLocally: jest.fn()
    }))
    jest.doMock('get-windows', () => ({ activeWindow: jest.fn(async () => null), openWindows: jest.fn(async () => []) }))
    jest.doMock('../captureNetworks', () => ({ getLastAuthorization: jest.fn(() => 'unknown') }))
    jest.doMock('../captureScreenshots', () => ({ PREVIOUS_SCREENSHOT_SCALE_FACTOR: 1, clearPreviousScreenshots: jest.fn() }))
    capture = require('../capture')
    capture.setCaptureInterval(5)
    capture.__test__.setFetchForTests(mockFetch)
    mainWindow = { isDestroyed: () => false, once: jest.fn(), removeListener: jest.fn(), webContents: { send: jest.fn(), executeJavaScript: jest.fn(async () => false) } }
    capture.initCapture(
      mainWindow,
      jest.fn(),
      () => token('alice'),
      () => false,
      { updateLocationPermission: jest.fn() }
    )
  })

  afterEach(() => capture.__test__.uploadRetryQueue.clear())

  const postCloudPayload = (...args) => capture.__test__.postCloudPayload(...args)

  test('a network failure is retryable and logs the error code', async () => {
    mockFetch.mockRejectedValueOnce(networkError())
    expect(await postCloudPayload({ timestamp: 1 }, token('alice'))).toEqual({ retryable: true })
    expect(log.error.mock.calls[0][1]).toBe('FetchError ETIMEDOUT: request to https://x failed, reason: ')
  })

  test('5xx and 429 are retryable, 400 is not', async () => {
    mockFetch.mockResolvedValueOnce(statusResponse(503))
    expect(await postCloudPayload({}, token('alice'))).toEqual({ retryable: true })
    mockFetch.mockResolvedValueOnce(statusResponse(429))
    expect(await postCloudPayload({}, token('alice'))).toEqual({ retryable: true })
    mockFetch.mockResolvedValueOnce(statusResponse(400, { error: 'no_valid_data' }))
    expect(await postCloudPayload({}, token('alice'))).toEqual({ retryable: false })
  })

  test('the failed capture is queued and sent on the next flush with the same body', async () => {
    const queue = capture.__test__.uploadRetryQueue
    mockFetch.mockRejectedValueOnce(networkError())
    const payload = { timestamp: Date.now(), screenshots: ['data:image/png;base64,AA'] }
    expect(await postCloudPayload(payload, token('alice'))).toEqual({ retryable: true })
    queue.enqueue(payload, token('alice'))
    expect(queue.size()).toBe(1)

    mockFetch.mockResolvedValueOnce(okResponse())
    await queue.flush()
    expect(queue.size()).toBe(0)
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual(payload)
  })

  test('a cycle whose upload fails is resent after the next cycle uploads', async () => {
    const send = capture.__test__.sendToServer
    const queue = capture.__test__.uploadRetryQueue
    mockFetch.mockRejectedValueOnce(networkError())
    expect(await send(token('alice'), ['data:image/png;base64,AA'], {}, null, { cycle: 1 })).toBe(false)
    expect(queue.size()).toBe(1)

    mockFetch.mockResolvedValue(okResponse())
    expect(await send(token('alice'), ['data:image/png;base64,BB'], {}, null, null)).toBe(true)
    await queue.flush()
    expect(queue.size()).toBe(0)
    const bodies = mockFetch.mock.calls.map((call) => JSON.parse(call[1].body))
    expect(bodies.map((b) => b.screenshots[0])).toEqual(['data:image/png;base64,AA', 'data:image/png;base64,BB', 'data:image/png;base64,AA'])
    expect(bodies[2].timestamp).toBe(bodies[0].timestamp)
    expect(bodies[2].clientTelemetry).toBeUndefined()
  })

  test('an upload the server refuses for good is not queued', async () => {
    mockFetch.mockResolvedValueOnce(statusResponse(400, { error: 'no_valid_data' }))
    expect(await capture.__test__.sendToServer(token('alice'), [], {}, null, null)).toBe(false)
    expect(capture.__test__.uploadRetryQueue.size()).toBe(0)
  })

  describe('upload failure notification', () => {
    const send = () => capture.__test__.sendToServer(token('alice'), [], {}, null, null)
    const failingNotices = () => mainWindow.webContents.send.mock.calls
      .filter(([channel, payload]) => channel === 'request-notification' && payload?.id === 'upload-failing')

    test('notifies once when the third upload in a row fails on the network', async () => {
      mockFetch.mockRejectedValue(networkError())
      await send()
      await send()
      expect(failingNotices()).toHaveLength(0)
      await send()
      expect(failingNotices()).toEqual([['request-notification', {
        id: 'upload-failing',
        title: "Can't reach DoneThat",
        message: "Your activity isn't being saved. Check your VPN, firewall or connection.",
        sticky: false
      }]])
      await send()
      await send()
      expect(failingNotices()).toHaveLength(1)
    })

    test('5xx counts toward the streak', async () => {
      mockFetch.mockResolvedValue(statusResponse(503))
      await send()
      await send()
      await send()
      expect(failingNotices()).toHaveLength(1)
    })

    test('a successful upload resets the streak, so the next outage notifies again', async () => {
      mockFetch.mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError())
      await send()
      await send()
      mockFetch.mockResolvedValueOnce(okResponse())
      await send()
      mockFetch.mockRejectedValue(networkError())
      await send()
      await send()
      expect(failingNotices()).toHaveLength(0)
      await send()
      expect(failingNotices()).toHaveLength(1)
    })

    test('a flaky network notifies at most once per 6 hours', async () => {
      const start = Date.now()
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(start)
      const outage = async () => {
        mockFetch.mockRejectedValue(networkError())
        await send()
        await send()
        await send()
        mockFetch.mockResolvedValueOnce(okResponse())
        await send()
      }
      try {
        await outage()
        expect(failingNotices()).toHaveLength(1)
        nowSpy.mockReturnValue(start + 5 * 60 * 60 * 1000)
        await outage()
        expect(failingNotices()).toHaveLength(1)
        nowSpy.mockReturnValue(start + 6 * 60 * 60 * 1000)
        await outage()
        expect(failingNotices()).toHaveLength(2)
      } finally {
        nowSpy.mockRestore()
      }
    })

    test('a successful queued retry also resets the streak', async () => {
      mockFetch.mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError())
      await send()
      await send()
      mockFetch.mockResolvedValue(okResponse())
      await capture.__test__.uploadRetryQueue.flush()
      mockFetch.mockRejectedValue(networkError())
      await send()
      await send()
      expect(failingNotices()).toHaveLength(0)
    })

    test('auth failures neither count nor reset the streak', async () => {
      mockFetch.mockRejectedValueOnce(networkError()).mockRejectedValueOnce(networkError())
      await send()
      await send()
      mockFetch.mockResolvedValueOnce(statusResponse(403))
      await send()
      expect(failingNotices()).toHaveLength(0)
      mockFetch.mockRejectedValueOnce(networkError())
      await send()
      expect(failingNotices()).toHaveLength(1)
    })

    test('signing out resets the streak', async () => {
      mockFetch.mockRejectedValue(networkError())
      await send()
      await send()
      capture.clearAccountCaptureState()
      await send()
      await send()
      expect(failingNotices()).toHaveLength(0)
    })
  })
})
