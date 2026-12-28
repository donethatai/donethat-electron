const fs = require('fs')
const path = require('path')
const { mockIpcMain, mockStore, mockSafeStorage } = require('./mocks')

const mockApplyExclusions = jest.fn()
const mockCheckPermissions = jest.fn(async () => true)
jest.mock('../appExclusionMasking', () => ({ applyAppExclusionsToDetailedScreenshots: mockApplyExclusions }))
jest.mock('../captureWindows', () => ({ checkPermissions: mockCheckPermissions }))
jest.mock('../captureScreenshots', () => ({ captureScreenshotDetailed: jest.fn(async () => [{ imageDataUrl: 'shot', displayId: '1', merged: false }]) }))
jest.mock('../processLocal', () => ({ resetLLMModels: jest.fn(), getLocalProvider: jest.fn() }))
jest.mock('get-windows', () => ({ activeWindow: jest.fn(), openWindows: jest.fn() }))
jest.mock('../capture', () => ({ getInputDataSettings: jest.fn(() => ({ audio: false })) }))
jest.mock('../captureAudio', () => ({
  getStatus: jest.fn(() => ({ recording: false })),
  startRecording: jest.fn(),
  stopRecording: jest.fn(),
  shutdownRecording: jest.fn()
}))

const SEALED = Buffer.from('from another keychain').toString('base64')
const rule = (appName) => ({ appName, titlePatterns: [], ignoreActivity: false })
const handlers = {}
const listeners = {}

const invoke = (channel, input) => handlers[channel]({}, input)
const manage = (mode) => listeners['apply-managed-app-settings']({}, { capture: { appExclusions: { mode, entries: [rule('Bank')] } } })
const storedNames = async () => (await invoke('get-app-exclusions')).exclusions.map(({ appName }) => appName).sort()

beforeAll(async () => {
  await require('../main-state').initState({
    checkRecording: jest.fn(),
    navigateToView: jest.fn(),
    overlayWindow: null,
    mainWindow: { webContents: { send: jest.fn() }, show: jest.fn(), focus: jest.fn(), isDestroyed: () => false }
  })
  mockIpcMain.handle.mock.calls.forEach(([channel, handler]) => { handlers[channel] = handler })
  mockIpcMain.on.mock.calls.forEach(([channel, listener]) => { listeners[channel] = listener })
})

beforeEach(() => {
  listeners['apply-managed-app-settings']({}, null)
  delete mockStore.store.appExclusions
  delete mockStore.store.appExclusionsMigratedToSettings
  mockStore.store.appExclusionsSealed = SEALED
})

test('rules that cannot be read are an error, not none', async () => {
  expect(await invoke('get-app-exclusions')).toMatchObject({ success: false })
  expect(await invoke('test-app-exclusions')).toMatchObject({ success: false, message: expect.stringContaining("can't be read") })
  expect(mockStore.store.appExclusionsSealed).toBe(SEALED)
})

test("an organization's minimum list does not replace rules that cannot be read", async () => {
  manage('minimum')
  expect(mockStore.store.appExclusionsSealed).toBe(SEALED)
  expect(mockStore.store.appExclusions).toBeUndefined()

  await invoke('save-app-exclusions', [rule('Mail')])
  expect(await storedNames()).toEqual(['Bank', 'Mail'])
})

test("an organization's fixed list does replace them", async () => {
  manage('fixed')
  expect(await storedNames()).toEqual(['Bank'])
})

describe('testing the masking', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  beforeEach(() => invoke('save-app-exclusions', [rule('Mail')]))
  afterEach(() => Object.defineProperty(process, 'platform', realPlatform))

  test('reports a mask that could not be drawn', async () => {
    mockApplyExclusions.mockResolvedValue([])
    expect(await invoke('test-app-exclusions')).toMatchObject({ success: false, message: expect.stringContaining('Masking failed') })
  })

  test.each([['darwin', false], ['win32', true], ['linux', true]])('without an active window on %s it goes on: %s', async (platform, goesOn) => {
    Object.defineProperty(process, 'platform', { value: platform })
    mockCheckPermissions.mockResolvedValue(false)
    mockApplyExclusions.mockClear().mockResolvedValue([])
    await invoke('test-app-exclusions')
    expect(mockApplyExclusions).toHaveBeenCalledTimes(goesOn ? 1 : 0)
  })
})

describe('the first sync with the account', () => {
  // settings.js runs in the window (Firebase, DOM), so only this function is taken from it.
  const settings = fs.readFileSync(path.join(__dirname, '../../src/settings.js'), 'utf8')
  const source = settings.slice(
    settings.indexOf('async function syncAppExclusionsFromSettings'),
    settings.indexOf('async function updateSettingsUI')
  )
  const saveUserSettings = jest.fn()
  const sync = new Function('ipcRenderer', 'saveUserSettings', 'isManagedValue', 'MANAGED_LIST_MODE_FIXED', `${source}\nreturn syncAppExclusionsFromSettings`)(
    { invoke }, saveUserSettings, () => false, 'fixed'
  )

  test('leaves rules that cannot be read alone and tries again', async () => {
    await sync([rule('Mail')], null)
    expect(mockStore.store.appExclusionsSealed).toBe(SEALED)
    expect(mockStore.store.appExclusions).toBeUndefined()
    expect(mockStore.store.appExclusionsMigratedToSettings).toBeUndefined()
    expect(saveUserSettings).not.toHaveBeenCalled()
  })

  test('uploads the rules an earlier version stored here', async () => {
    delete mockStore.store.appExclusionsSealed
    mockStore.store.appExclusions = [rule('Bank')]
    await sync([rule('Mail')], null)
    expect(saveUserSettings).toHaveBeenCalledWith('appExclusions', [rule('Mail'), rule('Bank')])
    expect(await storedNames()).toEqual(['Bank'])
    expect(JSON.stringify(mockStore.store)).not.toContain('"Bank"')
  })
})
