const mockSafeStorage = {
  isEncryptionAvailable: jest.fn(),
  getSelectedStorageBackend: jest.fn(),
  encryptString: jest.fn(),
  decryptString: jest.fn()
}
jest.mock('electron', () => ({ safeStorage: mockSafeStorage, app: { getPath: () => '/tmp' } }))

const { readMaskingRules, writeMaskingRules } = require('../maskingRules')

const rules = [{ appName: 'Secret bank', titlePatterns: [], ignoreActivity: false }]
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')

function settingsFile(content = {}) {
  return {
    content,
    get: (key) => content[key],
    set: jest.fn((key, value) => { content[key] = value }),
    delete: jest.fn((key) => { delete content[key] })
  }
}
const asText = (store) => JSON.stringify(store.content)

beforeEach(() => {
  mockSafeStorage.isEncryptionAvailable.mockReturnValue(true)
  mockSafeStorage.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
  mockSafeStorage.encryptString.mockImplementation((text) => Buffer.from([...text].reverse().join('')))
  mockSafeStorage.decryptString.mockImplementation((data) => [...data.toString()].reverse().join(''))
})
afterEach(() => Object.defineProperty(process, 'platform', realPlatform))

test('there are none before the first one', () => {
  expect(readMaskingRules(settingsFile())).toEqual([])
})

test('are read back, and not readable in the file', () => {
  const store = settingsFile()
  writeMaskingRules(store, rules)
  expect(readMaskingRules(store)).toEqual(rules)
  expect(asText(store)).not.toContain('Secret bank')
})

test('a list stored by an earlier version is kept, and encrypted at the first read', () => {
  const store = settingsFile({ appExclusions: rules })
  expect(readMaskingRules(store)).toEqual(rules)
  expect(asText(store)).not.toContain('Secret bank')
  expect(readMaskingRules(store)).toEqual(rules)
})

test('a list that cannot be encrypted or written again is still read', () => {
  const failing = settingsFile({ appExclusions: rules })
  failing.set.mockImplementation(() => { throw new Error('EPERM') })
  expect(readMaskingRules(failing)).toEqual(rules)
  expect(failing.content.appExclusions).toEqual(rules)

  mockSafeStorage.encryptString.mockImplementation(() => { throw new Error('locked') })
  const store = settingsFile({ appExclusions: rules })
  expect(readMaskingRules(store)).toEqual(rules)
  expect(store.content.appExclusions).toEqual(rules)
})

test.each([
  ['no keychain', () => mockSafeStorage.isEncryptionAvailable.mockReturnValue(false)],
  ['a Linux without a keyring', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    mockSafeStorage.getSelectedStorageBackend.mockReturnValue('basic_text')
  }]
])('stay readable with %s, never lost', (_label, arrange) => {
  arrange()
  const store = settingsFile({ appExclusionsSealed: 'older' })
  writeMaskingRules(store, rules)
  expect(store.content).toEqual({ appExclusions: rules })
  store.set.mockClear()
  expect(readMaskingRules(store)).toEqual(rules)
  expect(store.set).not.toHaveBeenCalled()
})

test.each([
  ['the keychain refuses', () => mockSafeStorage.decryptString.mockImplementation(() => { throw new Error('refused') })],
  ['the content is damaged', () => mockSafeStorage.decryptString.mockReturnValue('Secret bank')],
  ['it is not a list', () => mockSafeStorage.decryptString.mockReturnValue('{}')]
])('an encrypted list that cannot be read is an error and stays as it is: %s', (_label, arrange) => {
  arrange()
  const store = settingsFile({ appExclusionsSealed: 'sealed' })
  let error
  try { readMaskingRules(store) } catch (caught) { error = caught }
  expect(error).toMatchObject({ code: 'MASKING_RULES_UNREADABLE' })
  expect(String(error.stack)).not.toContain('Secret bank')
  expect(store.content).toEqual({ appExclusionsSealed: 'sealed' })
  expect(store.set).not.toHaveBeenCalled()
  expect(store.delete).not.toHaveBeenCalled()
})
