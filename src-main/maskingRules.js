const { app, safeStorage } = require('electron')

const READABLE_KEY = 'appExclusions'
const SEALED_KEY = 'appExclusionsSealed'
const MASKING_RULES_UNREADABLE = 'MASKING_RULES_UNREADABLE'

// Without the cause: a parse error quotes the rules, and errors end up in the log.
function unreadableError() {
  const error = new Error('The masking rules on this computer cannot be read')
  error.code = MASKING_RULES_UNREADABLE
  return error
}

function isMaskingRulesUnreadable(error) {
  return error?.code === MASKING_RULES_UNREADABLE
}

/** Linux without a keyring reports `basic_text`, which only scrambles with a fixed password. */
function hasKeychain() {
  try {
    if (!safeStorage.isEncryptionAvailable()) return false
    if (process.platform !== 'linux') return true
    return !['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend())
  } catch (_) {
    return false
  }
}

function seal(rules) {
  if (!hasKeychain()) return null
  try {
    return safeStorage.encryptString(JSON.stringify(rules)).toString('base64')
  } catch (_) {
    return null
  }
}

/**
 * Stores the masking rules encrypted, since they name what a person hides. Without a
 * keychain they stay readable: a lost rule would show what it hides.
 */
function writeMaskingRules(store, rules) {
  const sealed = seal(rules)
  if (sealed) {
    store.set(SEALED_KEY, sealed)
    store.delete(READABLE_KEY)
    return
  }
  store.set(READABLE_KEY, rules)
  store.delete(SEALED_KEY)
}

/**
 * The masking rules on this computer, [] when there are none. A readable list (earlier
 * versions, or no keychain at the time) is encrypted as soon as a keychain is there.
 * Throws when an encrypted list cannot be read, and leaves it as it is.
 */
function readMaskingRules(store) {
  const readable = store.get(READABLE_KEY)
  if (Array.isArray(readable)) {
    try {
      if (hasKeychain()) writeMaskingRules(store, readable)
    } catch (_) {
      // The settings file cannot be written now; the list was read, and the next read tries again.
    }
    return readable
  }

  const sealed = store.get(SEALED_KEY)
  if (!sealed) return []
  let rules
  try {
    rules = JSON.parse(safeStorage.decryptString(Buffer.from(sealed, 'base64')))
  } catch (_) {
    throw unreadableError()
  }
  if (!Array.isArray(rules)) throw unreadableError()
  return rules
}

/** The masking rules, for modules without a settings store of their own. */
function loadMaskingRules() {
  try {
    const { default: Store } = require('electron-store')
    return readMaskingRules(new Store({ name: 'donethat-config', cwd: app.getPath('userData') }))
  } catch (_) {
    throw unreadableError()
  }
}

module.exports = { readMaskingRules, writeMaskingRules, loadMaskingRules, isMaskingRulesUnreadable }
