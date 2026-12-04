const { nativeImage, ipcMain, shell, app, systemPreferences } = require('electron')
const { spawn } = require('child_process')
const path = require('path')
const log = require('electron-log')
const { default: Store } = require('electron-store')
const { getScreenSources } = require('./screenCaptureSemaphore')
const { recordPermissionCheck, recordSignal } = require('./telemetry')
const { categorizeScreenshotTestError, createScreenshotTestGate } = require('./linuxScreenshotTest')

// Store Linux screenshot command
let linuxScreenshotCommand = null

const LINUX_SCREENSHOT_TIMEOUT_MS = 5000
const LINUX_SCREENSHOT_KILL_AFTER_MS = 60 * 1000
// Screenshot commands run one at a time. The default command saves GNOME's animation
// and sound settings, turns them off and restores them afterwards; two overlapping
// runs would restore each other's "off" and leave them off for good. So the queue
// only moves on once the previous command has exited. A caller gives up after
// LINUX_SCREENSHOT_TIMEOUT_MS, but the command keeps running so it can still restore
// the settings; only after LINUX_SCREENSHOT_KILL_AFTER_MS is its whole process group
// killed, nested shells and gnome-screenshot included.
let linuxScreenshotQueue = Promise.resolve()
let linuxPermissionCheckInFlight = null
let activeLinuxScreenshot = null
const LINUX_SCREENSHOT_QUIT_WAIT_MS = 5000

function killProcessGroup(pid) {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (error.code === 'ESRCH') return
    log.warn('Unable to kill screenshot command process group:', error.message)
  }
}

// A zombie still has a /proc entry; it has exited, it just has not been reaped
// (the event loop is blocked while we wait here).
function isProcessRunning(pid) {
  try {
    const stat = require('fs').readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(stat.lastIndexOf(')') + 2).charAt(0)
    return state !== 'Z' && state !== 'X'
  } catch (_) {
    return false
  }
}

function waitForProcessExitSync(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  const sleeper = new Int32Array(new SharedArrayBuffer(4))
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid)) return
    Atomics.wait(sleeper, 0, 0, 50)
  }
}

// Called while the app quits. The detached command would outlive the app, and with it
// any screenshot it writes later, so give it a moment to finish (and restore the GNOME
// settings), then kill what is left and delete its output.
function stopLinuxScreenshotCommandForQuit() {
  const active = activeLinuxScreenshot
  if (!active) return
  activeLinuxScreenshot = null
  waitForProcessExitSync(active.pid, LINUX_SCREENSHOT_QUIT_WAIT_MS)
  killProcessGroup(active.pid)
  removeScreenshotOutput(active.outputPath)
}

if (process.platform === 'linux') {
  process.once('exit', stopLinuxScreenshotCommandForQuit)
}

function removeScreenshotOutput(outputPath) {
  try {
    require('fs').rmSync(outputPath, { force: true })
  } catch (error) {
    log.warn('Unable to remove screenshot output:', error.message)
  }
}

// Resolves once the command has exited (never rejects); `caller` is settled earlier on timeout.
// Whenever the caller did not get a successful result, the output file is removed on exit:
// a command that finishes after its caller gave up would otherwise leave a screenshot behind.
function runCommandToExit(command, outputPath, caller) {
  return new Promise((resolveExited) => {
    let finished = false
    let callerGaveUp = false
    let callerTimer = null
    let killTimer = null
    const finish = (error) => {
      if (finished) return
      finished = true
      clearTimeout(callerTimer)
      clearTimeout(killTimer)
      if (activeLinuxScreenshot?.outputPath === outputPath) activeLinuxScreenshot = null
      if (error || callerGaveUp) removeScreenshotOutput(outputPath)
      if (error) caller.reject(error)
      else caller.resolve()
      resolveExited()
    }

    let child
    try {
      child = spawn('/bin/sh', ['-c', command], { detached: true, stdio: 'ignore' })
    } catch (error) {
      finish(error)
      return
    }
    activeLinuxScreenshot = { pid: child.pid, outputPath }

    callerTimer = setTimeout(() => {
      callerGaveUp = true
      const timeoutError = new Error(`Screenshot command timed out after ${LINUX_SCREENSHOT_TIMEOUT_MS}ms`)
      timeoutError.timedOut = true
      caller.reject(timeoutError)
    }, LINUX_SCREENSHOT_TIMEOUT_MS)
    killTimer = setTimeout(() => {
      log.warn(`Screenshot command still running after ${LINUX_SCREENSHOT_KILL_AFTER_MS}ms; killing its process group`)
      killProcessGroup(child.pid)
    }, LINUX_SCREENSHOT_KILL_AFTER_MS)

    child.once('error', finish)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        finish(null)
        return
      }
      const exitError = new Error(`Screenshot command exited with ${signal || `code ${code}`}`)
      exitError.exitCode = code
      finish(exitError)
    })
  })
}

function runLinuxScreenshotCommand(commandTemplate, outputPath) {
  const command = commandTemplate.replace('%s', `"${outputPath}"`)
  let caller
  const callerResult = new Promise((resolve, reject) => {
    caller = { resolve, reject }
  })
  linuxScreenshotQueue = linuxScreenshotQueue.then(() => runCommandToExit(command, outputPath, caller))
  return callerResult
}

// Store the last captured screenshots for next upload, with the account they
// were captured for: another account's next capture must never carry them.
let lastScreenshots = null
let lastScreenshotTimestamp = null
let lastScreenshotUid = null

// Scale factor for previous screenshot (50% = 0.5)
const PREVIOUS_SCREENSHOT_SCALE_FACTOR = 0.5
// Maximum age factor for previous screenshot (1.5x the capture interval)
const PREVIOUS_SCREENSHOT_MAX_AGE_FACTOR = 1.5

// desktopCapturer probes can time out or briefly return no sources during cold start,
// especially while contending on the shared semaphore—retry before treating as denial.
// One policy for all platforms that use desktopCapturer (macOS, Windows); Linux uses checkLinuxScreenCapturePermission.
const PERMISSION_PROBE_TIMEOUT_MS = 7000
const PERMISSION_PROBE_MAX_ATTEMPTS = 4
// User-triggered checks (Settings buttons): cap worst-case wait — still one retry for flake.
const INTERACTIVE_PROBE_TIMEOUT_MS = 3000
const INTERACTIVE_PROBE_MAX_ATTEMPTS = 2
const PERMISSION_PROBE_BACKOFF_CAP_MS = 2000
const PERMISSION_PROBE_BACKOFF_BASE_MS = 400

function permissionProbeBackoffMs(attemptIndex) {
  return Math.min(PERMISSION_PROBE_BACKOFF_CAP_MS, PERMISSION_PROBE_BACKOFF_BASE_MS * (2 ** attemptIndex))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

let screenPermissionFocusListener = null
const PENDING_PERMISSION_POST_RESTART_FOCUS_KEY = 'pendingPermissionPostRestartFocus'
// macOS reads Screen Recording as "denied" both when refused and when never
// asked. Set once this machine has run the check that raises the system prompt,
// so the setup flow can tell "not asked yet" from "refused".
const MAC_SCREEN_PERMISSION_ASKED_KEY = 'macScreenPermissionAsked'
const DEFAULT_LINUX_SCREENSHOT_COMMAND = `bash -c 'getOriginalAnimationSetting=$(gsettings get org.gnome.desktop.interface enable-animations); getOriginalSoundSetting=$(gsettings get org.gnome.desktop.sound event-sounds); gsettings set org.gnome.desktop.interface enable-animations false; gsettings set org.gnome.desktop.sound event-sounds false; gnome-screenshot -f "%s"; gsettings set org.gnome.desktop.interface enable-animations $getOriginalAnimationSetting; gsettings set org.gnome.desktop.sound event-sounds $getOriginalSoundSetting'`

///// UTILITIES /////
function isValidImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) return false
  const commaIndex = dataUrl.indexOf(',')
  if (commaIndex < 0) return false
  const payload = dataUrl.slice(commaIndex + 1).trim()
  return payload.length > 0
}

function filterValidScreenshots(screenshots, source = 'unknown') {
  if (!Array.isArray(screenshots) || screenshots.length === 0) return []
  const valid = screenshots.filter((shot) => isValidImageDataUrl(shot))
  if (valid.length !== screenshots.length) {
    log.warn(`Dropped ${screenshots.length - valid.length} invalid screenshot(s) from ${source}`)
  }
  return valid
}

function getSourceLogContext(source, index, caller) {
  const thumbnailSize = source?.thumbnail?.getSize ? source.thumbnail.getSize() : {}
  return {
    caller,
    sourceIndex: index,
    sourceId: source?.id || 'unknown',
    sourceName: source?.name || 'unknown',
    displayId: source?.display_id || 'unknown',
    thumbWidth: thumbnailSize?.width || 0,
    thumbHeight: thumbnailSize?.height || 0
  }
}

function normalizeDisplayId(displayId) {
  if (displayId === undefined || displayId === null) return null
  const normalized = String(displayId).trim()
  if (!normalized || normalized.toLowerCase() === 'unknown') return null
  return normalized
}

function createScreenshotEntry(imageDataUrl, displayId = null, merged = false) {
  return {
    imageDataUrl,
    displayId: normalizeDisplayId(displayId),
    merged: !!merged
  }
}

function filterValidScreenshotEntries(entries, source = 'unknown') {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const valid = entries.filter((entry) => isValidImageDataUrl(entry?.imageDataUrl))
  if (valid.length !== entries.length) {
    log.warn(`Dropped ${entries.length - valid.length} invalid screenshot entr${entries.length - valid.length === 1 ? 'y' : 'ies'} from ${source}`)
  }
  return valid.map((entry) => createScreenshotEntry(entry.imageDataUrl, entry.displayId, entry.merged))
}

function markMacScreenPermissionAsked() {
  if (process.platform !== 'darwin') return
  try {
    const store = new Store({ name: 'donethat-config' })
    if (store.get(MAC_SCREEN_PERMISSION_ASKED_KEY) === true) return
    store.set(MAC_SCREEN_PERMISSION_ASKED_KEY, true)
  } catch (error) {
    log.warn('Failed to persist screen permission asked marker:', error?.message || error)
  }
}

function wasMacScreenPermissionAsked() {
  if (process.platform !== 'darwin') return false
  try {
    const store = new Store({ name: 'donethat-config' })
    return store.get(MAC_SCREEN_PERMISSION_ASKED_KEY) === true
  } catch (_) {
    return false
  }
}

function markPermissionFocusOnNextLaunch(reason = 'screen-permission') {
  try {
    const store = new Store({ name: 'donethat-config' })
    store.set(PENDING_PERMISSION_POST_RESTART_FOCUS_KEY, {
      reason,
      createdAt: Date.now()
    })
  } catch (error) {
    log.warn('Failed to persist post-restart focus marker:', error?.message || error)
  }
}

// Function to scale down a screenshot to the configured scale factor
function scaleScreenshotToPreviousSize(dataUrl) {
  try {
    if (!isValidImageDataUrl(dataUrl)) return dataUrl
    // Convert data URL to buffer
    const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '')
    const buffer = Buffer.from(base64Data, 'base64')
    
    // Create native image from buffer
    let img = nativeImage.createFromBuffer(buffer)
    
    // Get original dimensions
    const { width, height } = img.getSize()
    
    // Calculate scaled dimensions using the constant
    const newWidth = Math.round(width * PREVIOUS_SCREENSHOT_SCALE_FACTOR)
    const newHeight = Math.round(height * PREVIOUS_SCREENSHOT_SCALE_FACTOR)
    
    // Resize image to the configured scale factor
    const scaledImg = img.resize({ width: newWidth, height: newHeight })
    
    // Convert to JPEG with 70% quality (consistent with processScreenshotForUpload)
    const jpegBuffer = scaledImg.toJPEG(70)
    
    // Convert back to data URL
    return `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`
  } catch (error) {
    log.error(`Error scaling screenshot to ${PREVIOUS_SCREENSHOT_SCALE_FACTOR * 100}%:`, error)
    // Return original as fallback
    return dataUrl
  }
}

// Function to get the previous screenshots scaled down to the configured scale factor
// Only returns them if they're less than 1.5x the capture interval old and were
// captured for the same account (`uid`, from the cycle's token).
function getPreviousScreenshots(captureIntervalMinutes = null, uid = null) {
  if (!lastScreenshots || !lastScreenshotTimestamp || !captureIntervalMinutes) {
    return null
  }
  if ((uid || null) !== lastScreenshotUid) {
    return null
  }

  const now = Date.now()
  const screenshotAge = now - lastScreenshotTimestamp
  const maxAge = captureIntervalMinutes * 60 * 1000 * PREVIOUS_SCREENSHOT_MAX_AGE_FACTOR
  
  if (screenshotAge >= maxAge) {
    return null
  }

  const validScreenshots = filterValidScreenshots(lastScreenshots, 'previous-cache')
  if (validScreenshots.length === 0) {
    return null
  }
  
  return {
    timestamp: lastScreenshotTimestamp,
    images: validScreenshots.map((screenshot, index) => ({
      base64Data: screenshot,
      index
    }))
  }
}

// Function to save the current screenshots for next upload
function saveCurrentScreenshot(screenshots, uid = null) {
  const validScreenshots = filterValidScreenshots(screenshots, 'current-capture')
  if (validScreenshots.length > 0) {
    lastScreenshots = validScreenshots
    lastScreenshotTimestamp = Date.now()
    lastScreenshotUid = uid || null
  }
}

// Sign-out: nothing captured for the previous account is kept.
function clearPreviousScreenshots() {
  lastScreenshots = null
  lastScreenshotTimestamp = null
  lastScreenshotUid = null
}



async function probeDesktopCapturerScreenPermission(source = 'unknown', options = {}) {
  const interactive = !!options.interactive
  const startedAt = Date.now()
  const maxAttempts = interactive ? INTERACTIVE_PROBE_MAX_ATTEMPTS : PERMISSION_PROBE_MAX_ATTEMPTS
  const timeoutMs = interactive ? INTERACTIVE_PROBE_TIMEOUT_MS : PERMISSION_PROBE_TIMEOUT_MS
  let sawEmptySources = false

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const isLastAttempt = attempt === maxAttempts - 1
    let sources = null

    try {
      sources = await getScreenSources(
        {
          types: ['screen'],
          thumbnailSize: { width: 1, height: 1 }
        },
        {
          wait: true,
          timeoutMs,
          caller: 'permission_probe'
        }
      )
    } catch (error) {
      log.warn('[screen-capture] permission probe getSources rejected', {
        source,
        attempt,
        error: error?.message || String(error)
      })
      if (isLastAttempt) {
        if (sawEmptySources) {
          recordPermissionCheck('screen', source, 'denied', Date.now() - startedAt)
          return false
        }
        recordPermissionCheck('screen', source, 'error', Date.now() - startedAt)
        return false
      }
      await sleep(permissionProbeBackoffMs(attempt))
      continue
    }

    if (!sources) {
      if (!isLastAttempt) {
        await sleep(permissionProbeBackoffMs(attempt))
        continue
      }
      if (sawEmptySources) {
        recordPermissionCheck('screen', source, 'denied', Date.now() - startedAt)
        return false
      }
      recordPermissionCheck('screen', source, 'skipped_busy', Date.now() - startedAt)
      return undefined
    }

    if (sources.length === 0) {
      sawEmptySources = true
      if (!isLastAttempt) {
        await sleep(permissionProbeBackoffMs(attempt))
        continue
      }
      recordPermissionCheck('screen', source, 'denied', Date.now() - startedAt)
      return false
    }

    recordPermissionCheck('screen', source, 'granted', Date.now() - startedAt)
    return true
  }
}

// Synchronously read the macOS TCC database for screen-recording access.
// Returns 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown' | null (non-macOS or error).
// This is the OS-level authority and is not subject to the transient empty/timeout
// flakes that affect desktopCapturer.getSources during ScreenCaptureKit init,
// post-wake, or secure-desktop races.
function getMacScreenAccessStatus() {
  if (process.platform !== 'darwin') return null
  try {
    return systemPreferences.getMediaAccessStatus('screen')
  } catch (error) {
    log.warn('[screen-capture] Failed to read macOS TCC screen access status:', error?.message || error)
    return null
  }
}

// Function to check screen capture permission
async function checkScreenCapturePermission(source = 'unknown', probeOptions = {}) {
  const startedAt = Date.now()
  try {
    // Linux-specific handling
    if (process.platform === 'linux') {
      const hasPermission = await checkLinuxScreenCapturePermission()
      recordPermissionCheck('screen', source, hasPermission ? 'granted' : 'denied', Date.now() - startedAt)
      return hasPermission
    }

    // On macOS, prefer the TCC database over the desktopCapturer probe.
    // The probe can transiently return empty for reasons unrelated to permission
    // (ScreenCaptureKit cold-start, post-wake, secure-desktop), which used to flip
    // the cached state to "denied" even though access was granted.
    if (process.platform === 'darwin') {
      const tccStatus = getMacScreenAccessStatus()
      if (tccStatus === 'granted') {
        recordPermissionCheck('screen', source, 'granted', Date.now() - startedAt)
        try { recordSignal('screen_permission_resolved_via_tcc', { source, status: tccStatus }) } catch (_) {}
        return true
      }
      // 'restricted' is definitive (MDM); no prompt will ever come, so never probe.
      // 'denied' is not: CGPreflightScreenCaptureAccess reports it for an app that
      // has simply never been asked, and getSources is the only call that raises the
      // system prompt. Short-circuiting it on the interactive path left a first-run
      // user with no way to grant access at all, so that path probes anyway.
      if (tccStatus === 'restricted' || (tccStatus === 'denied' && !probeOptions.interactive)) {
        recordPermissionCheck('screen', source, 'denied', Date.now() - startedAt)
        try { recordSignal('screen_permission_resolved_via_tcc', { source, status: tccStatus }) } catch (_) {}
        return false
      }
      // 'not-determined', 'unknown', null, or an interactive check of 'denied'
      // → fall through to the active probe.
      if (probeOptions.interactive) markMacScreenPermissionAsked()
    }

    return await probeDesktopCapturerScreenPermission(source, probeOptions)
  } catch (error) {
    log.error('[screen-capture] Error checking screen capture permission:', error)
    recordPermissionCheck('screen', source, 'error', Date.now() - startedAt)
    return false
  }
}


// Function to load Linux screenshot command from store
async function loadLinuxScreenshotCommand() {
  try {
    if (process.platform !== 'linux') {
      return null;
    }

    // Load from the same store that main-state.js uses
    const { default: Store } = await import('electron-store');
    const store = new Store({ name: 'donethat-config' });
    let customCommand = store.get('linuxScreenshotCommand');
    
    // Always seed a default Linux command so Wayland fallback is available too.
    if (!customCommand) {
      customCommand = DEFAULT_LINUX_SCREENSHOT_COMMAND
      store.set('linuxScreenshotCommand', customCommand);
      log.info('Set default Linux screenshot command');
    }
    
    setLinuxScreenshotCommand(customCommand);
    
    return customCommand;
  } catch (error) {
    log.error('Error loading Linux screenshot command:', error);
    return null;
  }
}

// Function to set Linux screenshot command (called from main process)
function setLinuxScreenshotCommand(command) {
  linuxScreenshotCommand = command;
  if (command) {
    log.info('Using Linux screenshot command:', command);
  }
}

// Concurrent callers share one probe instead of queueing a screenshot each.
function checkLinuxScreenCapturePermission() {
  if (!linuxPermissionCheckInFlight) {
    linuxPermissionCheckInFlight = probeLinuxScreenCapture().finally(() => {
      linuxPermissionCheckInFlight = null
    })
  }
  return linuxPermissionCheckInFlight
}

// Linux-specific permission checking - only uses custom command
async function probeLinuxScreenCapture() {
  try {
    const fs = require('fs')
    const os = require('os')
    const tempDir = os.tmpdir()
    const testPath = path.join(tempDir, `test-screenshot-${Date.now()}.png`)
    
    // Load Linux command if not already loaded
    if (!linuxScreenshotCommand) {
      await loadLinuxScreenshotCommand();
    }
    
    // Linux command fallback
    if (linuxScreenshotCommand) {
      try {
        // Test the Linux command
        await runLinuxScreenshotCommand(linuxScreenshotCommand, testPath);
        
        if (fs.existsSync(testPath)) {
          fs.unlinkSync(testPath);
          return true;
        }
      } catch (e) {
        log.warn('Linux screenshot command failed:', e.message);
      }
    }
    return false
  } catch (error) {
    log.error('Linux screenshot permission check failed:', error)
    return false
  }
}

///// MAIN /////

// Use a single unified method for all platforms - only captures screenshots
async function captureScreenshotDetailed(options = {}) {
  try {
    const { caller = 'unknown' } = options
    let screenshotEntries = []
    
    // Use Linux-specific method on Linux platforms
    if (process.platform === 'linux') {
      screenshotEntries = await captureScreenshotsLinux()
    } else {
      const sources = await getScreenSources(
        {
          types: ['screen'],
          thumbnailSize: { width: 1920, height: 1080 }
        },
        {
          wait: true,
          timeoutMs: 10000,
          caller
        }
      )
      if (!sources) {
        log.warn('Screenshot capture skipped - timed out waiting for shared screen sources')
        return []
      }

      // Use the standard Electron approach for other platforms
      if (sources.length === 0) {
        log.warn('No screen sources found');
        return [];
      }
      // Process each source
      screenshotEntries = await Promise.all(
        sources.map(async (source, index) => {
          const context = getSourceLogContext(source, index, caller)
          let rawDataUrl = null
          try {
            rawDataUrl = source.thumbnail.toDataURL()
          } catch (error) {
            log.warn('[screen-capture] Failed to read source thumbnail', {
              ...context,
              reason: 'thumbnail_to_data_url_error',
              error: error?.message || String(error)
            })
            return null
          }

          if (!isValidImageDataUrl(rawDataUrl)) {
            log.warn('[screen-capture] Source produced invalid thumbnail data URL', {
              ...context,
              reason: 'invalid_raw_data_url',
              rawDataUrlLength: typeof rawDataUrl === 'string' ? rawDataUrl.length : 0,
              rawDataUrlPrefix: typeof rawDataUrl === 'string' ? rawDataUrl.slice(0, 40) : ''
            })
          }

          const processedImage = await processScreenshotForUpload(rawDataUrl, context)
          if (!processedImage) {
            return null
          }

          return createScreenshotEntry(processedImage, source?.display_id, false)
        })
      )
    }

    screenshotEntries = filterValidScreenshotEntries(screenshotEntries, 'capture')
    
    if (screenshotEntries.length === 0) {
      log.warn('No screenshots captured')
      return []
    }

    return screenshotEntries
  } catch (error) {
    log.error('Screenshot capture error:', error.message, error.stack)
    return []
  }
}

async function captureScreenshot(options = {}) {
  const screenshotEntries = await captureScreenshotDetailed(options)
  return screenshotEntries.map((entry) => entry.imageDataUrl)
}

// Simplified Linux screenshot function - only uses custom command
async function captureScreenshotsLinux() {
  try {
    if (!linuxScreenshotCommand) {
      await loadLinuxScreenshotCommand()
    }
    // If no Linux command available, abort
    if (!linuxScreenshotCommand) {
      log.error('No Linux screenshot command available')
      return []
    }
    
    const fs = require('fs')
    const os = require('os')
    const tempDir = os.tmpdir()
    const screenshotPath = path.join(tempDir, `screenshot-${Date.now()}.png`)
    
    // Only use Linux command
    try {
      await runLinuxScreenshotCommand(linuxScreenshotCommand, screenshotPath);
    } catch (e) {
      log.error(`Linux screenshot command failed: ${e.message}`)
      return []
    }
    
    // Process the screenshot if it was created successfully
    if (fs.existsSync(screenshotPath) && fs.statSync(screenshotPath).size > 0) {
      const screenshotData = fs.readFileSync(screenshotPath)
      const base64Data = `data:image/png;base64,${screenshotData.toString('base64')}`
      fs.unlinkSync(screenshotPath)
      
      // Process the merged screenshot (all monitors in one image)
      const processedImage = await processScreenshotForUpload(base64Data)
      if (!processedImage) {
        return []
      }
      return [createScreenshotEntry(processedImage, null, true)]
    } else {
      log.error('Screenshot file was not created or is empty')
      return []
    }
  } catch (error) {
    log.error('Failed to capture Linux screenshot:', error)
    return []
  }
}


// Simplified function to process screenshots using only Electron's nativeImage
async function processScreenshotForUpload(dataUrl, context = null) {
  try {
    if (!isValidImageDataUrl(dataUrl)) {
      log.warn('[screen-capture] processScreenshotForUpload received invalid data URL', {
        ...(context || {}),
        reason: 'invalid_data_url',
        dataUrlLength: typeof dataUrl === 'string' ? dataUrl.length : 0,
        dataUrlPrefix: typeof dataUrl === 'string' ? dataUrl.slice(0, 40) : ''
      })
      return null
    }
    // Convert data URL to buffer
    const base64Data = dataUrl.replace(/^data:image\/\w+;base64,/, '')
    if (!base64Data || base64Data.length === 0) {
      log.warn('[screen-capture] Empty base64 payload after stripping data URL prefix', {
        ...(context || {}),
        reason: 'empty_base64_payload'
      })
      return null
    }
    const buffer = Buffer.from(base64Data, 'base64')
    if (!buffer || buffer.length === 0) {
      log.warn('[screen-capture] Decoded image buffer is empty', {
        ...(context || {}),
        reason: 'empty_decoded_buffer',
        base64Length: base64Data.length
      })
      return null
    }
    
    // Create native image from buffer
    let img = nativeImage.createFromBuffer(buffer)
    
    // Get original dimensions
    const { width, height } = img.getSize()
    if (!width || !height) {
      log.warn('[screen-capture] nativeImage created with empty dimensions', {
        ...(context || {}),
        reason: 'empty_native_image',
        decodedBufferLength: buffer.length
      })
      return null
    }
    
    // Calculate new dimensions with 819px constraint on shorter edge
    let newWidth = width
    let newHeight = height
    const targetShortEdge = 819
    
    if (width < height) {
      // Width is shorter
      if (width > targetShortEdge) {
        const aspectRatio = height / width
        newWidth = targetShortEdge
        newHeight = Math.round(newWidth * aspectRatio)
      }
    } else {
      // Height is shorter
      if (height > targetShortEdge) {
        const aspectRatio = width / height
        newHeight = targetShortEdge
        newWidth = Math.round(newHeight * aspectRatio)
      }
    }
    
    // Resize image if needed
    if (newWidth !== width || newHeight !== height) {
      img = img.resize({ width: newWidth, height: newHeight })
    }
    
    // Convert to JPEG with 70% quality
    const jpegOptions = { quality: 70 }
    const jpegBuffer = img.toJPEG(jpegOptions.quality)
    if (!jpegBuffer || jpegBuffer.length === 0) {
      log.warn('[screen-capture] JPEG conversion returned empty buffer', {
        ...(context || {}),
        reason: 'empty_jpeg_buffer',
        inputWidth: width,
        inputHeight: height
      })
      return null
    }
    
    // Convert back to data URL
    return `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`
  } catch (error) {
    log.warn('[screen-capture] Error processing screenshot for upload', {
      ...(context || {}),
      reason: 'process_exception',
      error: error?.message || String(error)
    })
    return null
  }
}

// Set up by initScreenCapturePermissionHandling (needs its state manager).
let testSavedLinuxScreenshotCommand = async () => ({ success: false, error: 'failed' })

// Initialize screen capture permission handling
function initScreenCapturePermissionHandling(mainWindow, stateManager, checkAndAdjustRecording, sendOverlayState) {
  ipcMain.on('requestScreenCapturePermission', async (_event, shouldOpenSettings = true) => {
    // Never open system settings if permission is already granted.
    try {
      let alreadyGranted = await checkScreenCapturePermission('request', { interactive: true });
      if (alreadyGranted === undefined) {
        alreadyGranted = stateManager?.hasScreenCapturePermission();
      }
      if (!alreadyGranted) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        let secondCheck = await checkScreenCapturePermission('request-recheck', { interactive: true });
        if (secondCheck === undefined) {
          secondCheck = stateManager?.hasScreenCapturePermission();
        }
        alreadyGranted = !!(alreadyGranted || secondCheck);
      }
      if (alreadyGranted) {
        stateManager?.updateScreenCapturePermission(true);
        if (mainWindow) {
          mainWindow.webContents.send('screenCapturePermission', {
            hasPermission: true,
            source: 'request'
          });
        }
        // Granted while a recording waited for it (the setup flow's sources
        // step after its privacy step): start now, not at the next heartbeat.
        if (checkAndAdjustRecording) checkAndAdjustRecording('screen-permission-request');
        return;
      }
    } catch (_) {}

    if (shouldOpenSettings !== true) {
      stateManager?.updateScreenCapturePermission(false);
      if (mainWindow) {
        mainWindow.webContents.send('screenCapturePermission', {
          hasPermission: false,
          source: 'request'
        });
      }
      return;
    }

    stateManager?.updateScreenCapturePermission(false);
    if (mainWindow) {
      mainWindow.webContents.send('screenCapturePermission', {
        hasPermission: false,
        source: 'request'
      });
    }

    if (process.platform === 'darwin') {
      markPermissionFocusOnNextLaunch('screen-permission')
      shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
    } else if (process.platform === 'win32') {
      shell.openExternal('ms-settings:privacy-graphicscaptureprogrammatic')
    } else {
      // Linux/other: no direct settings deep-link here. Report current denied state only.
      stateManager?.updateScreenCapturePermission(false);
      if (mainWindow) {
        mainWindow.webContents.send('screenCapturePermission', {
          hasPermission: false,
          source: 'request'
        });
      }
      return;
    }

    // After opening settings, we should check permission again when app regains focus
    if (screenPermissionFocusListener) {
      app.removeListener('browser-window-focus', screenPermissionFocusListener)
      screenPermissionFocusListener = null
    }

    const focusListener = async () => {
      // Remove listener immediately to prevent multiple triggers
      if (screenPermissionFocusListener === focusListener) {
        screenPermissionFocusListener = null
      }
      app.removeListener('browser-window-focus', focusListener);

      const oldPermission = stateManager?.hasScreenCapturePermission();
      const probeResult = await checkScreenCapturePermission('focus-recheck');
      const resolved =
        probeResult === undefined ? oldPermission : probeResult;
      stateManager?.updateScreenCapturePermission(resolved);

      if (stateManager?.hasScreenCapturePermission() !== oldPermission && mainWindow) { // Check if permission *changed*
        mainWindow.webContents.send('screenCapturePermission', {
          hasPermission: stateManager?.hasScreenCapturePermission(),
          source: 'request'
        });

        // Re-evaluate recording state based on permission change
        if (checkAndAdjustRecording) checkAndAdjustRecording();
        if (sendOverlayState) sendOverlayState();
      }
    };

    screenPermissionFocusListener = focusListener
    app.on('browser-window-focus', focusListener);
  });

  // Test Linux screenshot command handler
  ipcMain.handle('test-linux-screenshot-command', async (event, command) => testLinuxScreenshotCommand(command));

  // Setup flow (web app, "desktop:linux-screenshot-test"): tests the command
  // capture actually uses, the saved one or the default. A pass is the same
  // evidence the Linux permission probe looks for, so it also marks screen
  // capture as working; a failure leaves the current state alone. The page only
  // gets a category (linuxScreenshotTest.js); the detail is logged here.
  ipcMain.handle('linux-screenshot:test-saved', async () => {
    if (process.platform !== 'linux') return { success: false, error: 'not-linux' };
    return testSavedLinuxScreenshotCommand();
  });

  testSavedLinuxScreenshotCommand = createScreenshotTestGate({
    run: async () => {
      const command = await loadLinuxScreenshotCommand();
      const result = await testLinuxScreenshotCommand(command);
      if (!result.success) {
        log.warn('[onboarding] Linux screenshot test failed:', result.message);
        return { success: false, error: result.reason || 'failed' };
      }
      if (!stateManager?.hasScreenCapturePermission()) {
        stateManager?.updateScreenCapturePermission(true);
        if (mainWindow) {
          mainWindow.webContents.send('screenCapturePermission', {
            hasPermission: true,
            source: 'linux-screenshot-test'
          });
        }
        if (checkAndAdjustRecording) checkAndAdjustRecording('linux-screenshot-test');
        if (sendOverlayState) sendOverlayState();
      }
      return { success: true };
    }
  });
}

async function testLinuxScreenshotCommand(command) {
  try {
    if (!command || typeof command !== 'string') {
      throw new Error('Invalid command provided');
    }

    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    // Create a temporary file for testing
    const tempDir = os.tmpdir();
    const testPath = path.join(tempDir, `test-screenshot-${Date.now()}.png`);

    try {
      await runLinuxScreenshotCommand(command, testPath);
      
      // Check if the file was created and has content
      if (fs.existsSync(testPath) && fs.statSync(testPath).size > 0) {
        // Clean up the test file
        fs.unlinkSync(testPath);
        return { success: true, message: 'Command test successful' };
      } else {
        return { success: false, reason: 'no-screenshot', message: 'Command executed but no screenshot file was created' };
      }
    } catch (execError) {
      // Clean up test file if it exists
      try {
        if (fs.existsSync(testPath)) {
          fs.unlinkSync(testPath);
        }
      } catch (cleanupError) {
        // Ignore cleanup errors
      }
      
      return { 
        success: false, 
        reason: categorizeScreenshotTestError(execError),
        message: `Command failed: ${execError.message}` 
      };
    }
  } catch (error) {
    log.error('Error testing Linux screenshot command:', error);
    return { success: false, reason: 'failed', message: error.message };
  }
}

module.exports = {
  captureScreenshot,
  captureScreenshotDetailed,
  checkScreenCapturePermission,
  getMacScreenAccessStatus,
  wasMacScreenPermissionAsked,
  getPreviousScreenshots,
  saveCurrentScreenshot,
  clearPreviousScreenshots,
  scaleScreenshotToPreviousSize,
  PREVIOUS_SCREENSHOT_SCALE_FACTOR,
  initScreenCapturePermissionHandling,
  setLinuxScreenshotCommand,
  loadLinuxScreenshotCommand,
  stopLinuxScreenshotCommandForQuit
} 
