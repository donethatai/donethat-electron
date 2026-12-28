/** A cycle whose masking rules cannot be read goes on without pictures and window data, and says why. */

describe('masking in the capture cycle', () => {
  const screenshots = [{ imageDataUrl: 'raw', displayId: '1', merged: false }]
  const unreadable = () => Object.assign(new Error('cannot be read'), { code: 'MASKING_RULES_UNREADABLE' })
  let capture
  let mainWindow
  let applyExclusions
  let processTimelineData

  beforeEach(() => {
    jest.resetModules()
    jest.useFakeTimers()
    applyExclusions = jest.fn()
    processTimelineData = jest.fn(async () => [])
    jest.doMock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
    jest.doMock('electron', () => ({
      ipcMain: { on: jest.fn(), handle: jest.fn() },
      powerMonitor: { getSystemIdleTime: () => 0, on: jest.fn() }
    }))
    jest.doMock('electron-store', () => ({
      __esModule: true,
      default: jest.fn(() => ({ get: jest.fn(), set: jest.fn(), delete: jest.fn() }))
    }))
    jest.doMock('../imageDiff', () => ({ applyImageDiffBoundingBoxes: jest.fn() }))
    jest.doMock('../processLocal', () => ({ isLocalProcessingAvailable: jest.fn(), getLocalProvider: jest.fn(), processDataLocally: jest.fn() }))
    jest.doMock('get-windows', () => ({ activeWindow: jest.fn(), openWindows: jest.fn() }))
    jest.doMock('../captureNetworks', () => ({ getLastAuthorization: jest.fn(() => 'unknown') }))
    jest.doMock('../captureScreenshots', () => ({ PREVIOUS_SCREENSHOT_SCALE_FACTOR: 1 }))
    jest.doMock('../appExclusionMasking', () => ({ applyAppExclusionsToDetailedScreenshots: applyExclusions }))
    jest.doMock('../captureWindows', () => ({
      isTracking: () => true,
      startTracking: jest.fn(),
      stopTracking: jest.fn(),
      getTimelineBuffer: () => [{ app: 'Bank', title: 'Balance', timestamp: '2026-06-16T08:00:00Z' }],
      processTimelineData
    }))
    capture = require('../capture')
    capture.setCaptureInterval(5)
    mainWindow = {
      isDestroyed: () => false,
      once: jest.fn(),
      removeListener: jest.fn(),
      webContents: { send: jest.fn(), executeJavaScript: jest.fn(async () => false) }
    }
    capture.initCapture(mainWindow, jest.fn(), () => 'token', () => false, { updateLocationPermission: jest.fn() })
  })
  afterEach(() => {
    jest.clearAllTimers()
    jest.useRealTimers()
  })

  const mask = (provider) => capture.__test__.maskScreenshotsForCycle(screenshots, provider)
  const notices = () => mainWindow.webContents.send.mock.calls.filter(
    ([channel, payload]) => channel === 'request-notification' && payload.id === 'masking-rules-unreadable'
  )

  test.each([null, 'gemini', 'bundled'])('drops the screenshots when masking throws (provider %s)', async (provider) => {
    applyExclusions.mockRejectedValue(new Error('mask failed'))
    expect(await mask(provider)).toEqual([])
    expect(notices()).toHaveLength(0)
  })

  test('says why when the rules cannot be read, once in six hours', async () => {
    applyExclusions.mockRejectedValue(unreadable())
    expect(await mask(null)).toEqual([])
    expect(await mask(null)).toEqual([])
    expect(notices()).toHaveLength(1)
    jest.advanceTimersByTime(6 * 60 * 60 * 1000)
    await mask(null)
    expect(notices()).toHaveLength(2)
  })

  test('leaves the window data out for the same reason, without calling it a permission problem', async () => {
    processTimelineData.mockRejectedValue(unreadable())
    capture.__test__.updateInputDataSettings({ windows: true, screen: true, audio: false, systemAudio: false, location: false })
    const input = await capture.collectInputData(false)
    expect(input.activity).toEqual([])
    expect(input.captureErrors.windows).toBeFalsy()
    expect(notices()).toHaveLength(1)
  })
})
