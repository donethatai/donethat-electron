const mockLoadMaskingRules = jest.fn()
jest.mock('../maskingRules', () => ({ loadMaskingRules: mockLoadMaskingRules }))
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }))
jest.mock('get-windows', () => ({ activeWindow: jest.fn(), openWindows: jest.fn() }))
jest.mock('../telemetry', () => ({
  recordPermissionCheck: jest.fn(),
  recordActiveWindowProbeTimeout: jest.fn(),
  recordWindowHelperRun: jest.fn(),
  recordWindowHelperInFlight: jest.fn()
}))
jest.mock('electron', () => ({
  systemPreferences: { getMediaAccessStatus: jest.fn(() => 'denied') },
  ipcMain: { on: jest.fn() },
  screen: { getAllDisplays: () => [], getDisplayMatching: () => null },
  app: { on: jest.fn(), getPath: () => '/tmp' }
}))

const { activeWindow, openWindows } = require('get-windows')
const { getAllVisibleWindows, processTimelineData } = require('../captureWindows')

describe('window data and the masking rules', () => {
  const timeline = [{ app: 'Bank', title: 'Balance', timestamp: '2026-06-16T08:00:00Z' }]

  test('goes on unless a rule leaves it out', async () => {
    mockLoadMaskingRules.mockReturnValue([{ appName: 'Bank', titlePatterns: [], ignoreActivity: false }])
    expect(await processTimelineData(timeline)).toHaveLength(1)
    mockLoadMaskingRules.mockReturnValue([{ appName: 'Bank', titlePatterns: [], ignoreActivity: true }])
    expect(await processTimelineData(timeline)).toEqual([])
  })

  test('does not go on when the rules cannot be read', async () => {
    mockLoadMaskingRules.mockImplementation(() => { throw new Error('cannot be read') })
    await expect(processTimelineData(timeline)).rejects.toThrow('cannot be read')
  })
})

describe('window list without an active window', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  const onPlatform = (value) => Object.defineProperty(process, 'platform', { value })

  beforeEach(() => {
    activeWindow.mockReset().mockResolvedValue(undefined)
    openWindows.mockReset().mockResolvedValue([
      { id: 1, title: 'Balance', owner: { name: 'Bank' }, bounds: { x: 0, y: 0, width: 10, height: 10 } }
    ])
  })
  afterEach(() => Object.defineProperty(process, 'platform', realPlatform))

  test.each(['win32', 'linux'])('still lists the others on %s', async (platform) => {
    onPlatform(platform)
    expect(await getAllVisibleWindows()).toEqual([expect.objectContaining({ appName: 'Bank' })])
    activeWindow.mockRejectedValue(new Error('probe failed'))
    expect(await getAllVisibleWindows()).toEqual([expect.objectContaining({ appName: 'Bank' })])
  })

  test('lists none on macOS without the permission', async () => {
    onPlatform('darwin')
    expect(await getAllVisibleWindows()).toEqual([])
    expect(openWindows).not.toHaveBeenCalled()
  })
})
