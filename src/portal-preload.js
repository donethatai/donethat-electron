const { ipcRenderer, contextBridge } = require('electron');

const ALLOWED_SEND_TO_HOST_CHANNELS = [
  'auth:logout',
  'auth:google-signin',
  'auth:google-reauth',
  'desktop:open-setup',
  // Sent by the portal's Recording settings. It was missing here, so every
  // interval change the web app made was dropped before reaching the host.
  'updateCaptureInterval',
  // Light/dark preference from the portal's Settings > Appearance.
  'theme:set',
  // Setup flow's recording sources step (capability "onboarding-sources"),
  // handled in src/onboarding-bridge.js.
  'desktop:sources-request',
  'desktop:sources-set',
  'desktop:linux-screenshot-test',
  'desktop:start-recording'
];
const TRUSTED_PORTAL_ORIGIN = 'https://app.donethat.ai';

/**
 * What this build can do, for the portal to gate its UI on.
 *
 * This file ships inside the app, so what it advertises is an exact statement
 * about the running binary. That is what lets the web app deploy ahead of the
 * desktop app: an older build exposes no `host` at all, so portal surfaces that
 * need one stay hidden until the app that can serve them is installed. Only
 * list a capability once the host actually implements it - the portal trusts
 * this list and will not feature-detect any further.
 */
const HOST_CAPABILITIES = ['setup-overlay', 'masking-sync', 'theme-sync', 'local-llm-status', 'onboarding-sources', 'share-image'];

/**
 * Whether this machine has its own LLM configured, as a bare boolean.
 *
 * Same test `processLocal` uses to pick the local path. The portal only needs
 * the yes/no for its Settings label, so endpoints, models and key sources stay
 * on this side of the bridge.
 */
async function isLocalLlmConfigured() {
  try {
    const result = await ipcRenderer.invoke('get-local-processing-state');
    if (!result || !result.success) return false;
    const state = result.state || {};
    return !!(state.bundled && state.bundled.enabled)
      || !!(state.gemini && state.gemini.hasKey)
      || !!(state.openAICompatible && state.openAICompatible.endpoint);
  } catch (e) {
    return false;
  }
}

function getAppVersion() {
  try {
    return require('../package.json').version || null;
  } catch (e) {
    return null;
  }
}

function postDesktopMessage(message) {
  window.postMessage(message, TRUSTED_PORTAL_ORIGIN);
}

// Listen for messages from the host renderer (main window)
ipcRenderer.on('auth:setToken', (_event, token) => {
  postDesktopMessage({ source: 'donethat-desktop', type: 'auth:setToken', payload: { token } });
});

ipcRenderer.on('auth:logout', () => {
  postDesktopMessage({ source: 'donethat-desktop', type: 'auth:logout' });
  try { localStorage.clear(); } catch (e) {}
  try { sessionStorage.clear(); } catch (e) {}
});

ipcRenderer.on('auth:setCustomToken', (_event, payload) => {
  postDesktopMessage({ source: 'donethat-desktop', type: 'auth:setCustomToken', payload: payload || {} });
});

// Host -> portal: open the web app's Log time dialog on the current page.
ipcRenderer.on('desktop:log-time', () => {
  postDesktopMessage({ source: 'donethat-desktop', type: 'desktop:log-time' });
});

// Host -> portal: revalidate cached data in place. Sent when the window comes
// back after being hidden, in place of the reload that used to happen there.
ipcRenderer.on('desktop:refresh-data', () => {
  postDesktopMessage({ source: 'donethat-desktop', type: 'desktop:refresh-data' });
});

// Host -> portal: the Setup overlay closed, so the local LLM may have changed.
ipcRenderer.on('desktop:local-llm-changed', async () => {
  const configured = await isLocalLlmConfigured();
  postDesktopMessage({ source: 'donethat-desktop', type: 'desktop:local-llm-changed', payload: { configured } });
});

// Host -> portal: replies to the setup flow's recording sources requests.
const ONBOARDING_REPLY_CHANNELS = [
  'desktop:sources-state',
  'desktop:linux-screenshot-result',
  'desktop:recording-started'
];
for (const channel of ONBOARDING_REPLY_CHANNELS) {
  ipcRenderer.on(channel, (_event, payload) => {
    postDesktopMessage({ source: 'donethat-desktop', type: channel, payload: payload || {} });
  });
}

ipcRenderer.on('auth:reauth-result', (_event, payload) => {
  postDesktopMessage({ source: 'donethat-desktop', type: 'auth:reauth-result', payload: payload || {} });
});

// Securely expose APIs to the webview page
contextBridge.exposeInMainWorld('Donethat', {
  /**
   * Puts a PNG on the system clipboard. A blob or ClipboardItem from inside the
   * webview is not reliable, so the main process writes it.
   * @param {string} dataUrl `data:image/png;base64,...`
   * @returns {Promise<boolean>} whether it was copied
   */
  copyImage: (dataUrl) => ipcRenderer.invoke('share:copy-image', dataUrl)
    .then((result) => !!(result && result.success))
    .catch(() => false),
  /**
   * Saves a PNG through the system save dialog. A download started inside the
   * webview goes nowhere, so the main process asks where and writes the file.
   * @param {string} dataUrl `data:image/png;base64,...`
   * @param {string} filename suggested file name
   * @returns {Promise<boolean>} whether a file was written (false when cancelled)
   */
  saveImage: (dataUrl, filename) => ipcRenderer.invoke('share:save-image', { dataUrl, filename })
    .then((result) => !!(result && result.success))
    .catch(() => false),
  openLink: (url) => {
    try {
      ipcRenderer.sendToHost('portal:open-link', url);
    } catch (e) {}
  },
  host: {
    appVersion: getAppVersion(),
    platform: process.platform,
    capabilities: HOST_CAPABILITIES.slice(),
    isLocalLlmConfigured
  }
});

contextBridge.exposeInMainWorld('__electronIpcRenderer', {
  /**
   * @returns {boolean} whether the message was actually handed to the host.
   *
   * The portal gates its UI on `host.capabilities`, but that list and the
   * allowlist above are two arrays that can disagree. Reporting the drop is what
   * lets the caller say so instead of leaving a control that does nothing.
   */
  sendToHost: (channel, payload) => {
    if (!ALLOWED_SEND_TO_HOST_CHANNELS.includes(channel)) return false;
    try {
      ipcRenderer.sendToHost(channel, payload);
      return true;
    } catch (e) {
      return false;
    }
  }
});

// Backward compatibility: web app may call __realIpcRenderer.send('auth:logout')
contextBridge.exposeInMainWorld('__realIpcRenderer', {
  send: (channel, ...args) => {
    if (channel === 'auth:logout') {
      ipcRenderer.sendToHost('auth:logout');
    } else {
      console.warn(`Blocked unauthorized IPC send from portal: ${channel}`);
    }
  }
});
