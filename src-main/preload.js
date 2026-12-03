const { contextBridge, ipcRenderer } = require('electron');

try {
  require('@sentry/electron/preload');
} catch (error) {
  console.warn('Failed to initialize Sentry preload bridge:', error?.message || error);
}

// Whitelisted channels for sending messages to main process
// Keep this in sync with all ipcRenderer.send(...) usages in src/*
const validSendChannels = [
  // Auth / lifecycle
  'login',
  'logout',
  'token-refreshed',
  'renderer:ready-for-auth',
  'initialAuthCheck',
  'auth:step',
  'app:relaunch',

  // Navigation / UI
  'navigate',
  'router:open-link',
  // Light/dark preference relayed from the portal (src-main/theme.js)
  'theme:set',

  // Recording / permissions
  'pauseForMs',
  'pauseForToday',
  'resumeRecording',
  'requestWindowsPermission',
  'requestScreenCapturePermission',
  'requestMicrophonePermission',
  'requestSystemAudioPermission',
  'requestLocationPermission',
  'updateLocationFeatureEnabled',
  'updateOnboardingHold',
  'checkScreenCapturePermission',
  'updateInputDataSettings',
  'updateCaptureInterval',

  'updateSaveCaptureData',
  'updateSaveCaptureDataPath',
  'updateClientTelemetry',
  'apply-managed-app-settings',
  'updateWorkhours',
  'updateWorkdays',
  'updateHoliday',
  'updateDayEndTime',
  'updateDesktopWorkdayEnded',
  'audio-device-changed',

  // Chat
  'chat:set-messages',
  'chat:recent-chats-updated',
  'chat:message-result',
  'chat:load-chat-result',
  'chat:composing',
  'feedback:open-with-chat-history',

  // Overlay / windows
  'overlay:show-if-hidden',
  'overlay:resize',
  'overlay:move-by',
  'overlay:hide',
  'overlay:open-main',
  'overlay:toggle',
  'create-overlay-if-needed',
  'focus-app-window',
  'updateUserStatus',
  'telemetry:signal',

  // Notifications
  'background:notify',
  'background:hide',

  // Updates
  'update:install',
  'update:open-download-page',

  // Dashboard / summary
  'summarySubmitted',
  'pauseUntilTomorrow',
  'finishDay:restorePause'
];

// Whitelisted channels for invoking main process handlers (async/promise)
// Keep this in sync with all ipcRenderer.invoke(...) usages in src/*
const validInvokeChannels = [
  // App / platform
  'get-app-version',
  'get-platform-info',
  'check-main-window-focus',
  'checkWindowsPermission',
  'checkMicrophonePermission',
  'checkLocationPermission',

  // Settings / Tailwind-related helpers
  'settings:load',
  'get-linux-autostart',
  'set-linux-autostart',
  'get-linux-screenshot-command',
  'save-linux-screenshot-command',
  'test-linux-screenshot-command',
  'linux-screenshot:test-saved',
  'get-gemini-api-key',
  'get-local-processing-state',
  'save-gemini-api-key',
  'clear-gemini-api-key',
  'get-openai-compatible-config',
  'save-openai-compatible-config',
  'clear-openai-compatible-config',
  'get-app-exclusions',
  'get-app-exclusions-migrated',
  'set-app-exclusions-migrated',
  'save-app-exclusions',
  'test-app-exclusions',
  'test-local-processing',
  'localModel:get-status',
  'localModel:delete',
  'localModel:set-enabled',
  'get-save-capture-data',
  'get-client-telemetry',
  'choose-capture-dump-folder',

  // Chat / capture
  'chat:reset',
  'chat:capture-screenshot',
  'chat:send-message',
  'chat:get-recent-chats',
  'chat:load-chat',
  'capture-feedback-screenshot',

  // UI helpers
  'open-external',
  'get-debug-flag',
  'get-main-window-visibility',
  'hotkey:get',
  'hotkey:set',
  'log-time-hotkey:get',
  'log-time-hotkey:set',
  'getInitialPauseState',
  'onboarding:start-recording',
  'onboarding:os-permission-status',
  'onboarding:get-hold-state',
  'update:check-status',
  'auto-update:get-disabled',
  'auto-update:toggle-disabled',

  // Auth server
  'auth:google-signin',
  'auth:google-signin-prefetch',
  'auth:google-signin-cancel',
  'auth:google-reauth'
];

// Whitelisted channels for receiving messages from main process
// Keep this in sync with all ipcRenderer.on(...) usages in src/*
const validReceiveChannels = [
  // Auth
  'logout',
  'refresh-token',
  'auth-error',
  'firebase-custom-token',
  'auth:custom-token-for-portal',
  'auth:reauth-result-for-portal',
  'auth:calendar-linked',
  'auth:worktool-grant',

  // Chat
  'chat:receive-messages',
  'chat:message-update',
  'chat:recent-chats-updated',
  'chat:load-chat-result',
  'chat:process-message',
  'chat:reset-state',
  'chat:get-recent-chats',
  'chat:load-chat',
  'chat:overlay-composing',
  'liquid-glass-active',
  'feedback:open',

  // Webview / hotkey / updates
  'app:window-hidden',
  'app:window-shown',
  'overlay:visibility',
  'webview:reload',
  'webview:unload',
  'app:power-resume',
  'hotkey:updated',
  'log-time-hotkey:updated',
  'shortcuts:toggle',
  'portal:log-time',
  'update:available',
  'update:not-available',

  // Permissions / recording
  'linux-windows-permission-notice',
  'linux-audio-permission-notice',
  'linux-pactl-missing-notice',
  'screenCapturePermission',
  'microphonePermission',
  'locationPermission',
  'systemAudioPermission',
  'systemAudioPermission-recheck',
  'windowsPermission',
  'pauseStateChanged',
  'onboarding:hold-state',
  'flag-permission-issues',

  // On-device model
  'localModel:status',

  // Analytics / notifications
  'analytics-event',
  'request-notification',
  'inapp:hide',

  // Navigation / routing
  'navigate',
  'router:open-link'
];

contextBridge.exposeInMainWorld('electronAPI', {
  send: (channel, data) => {
    if (validSendChannels.includes(channel)) {
      ipcRenderer.send(channel, data);
    } else {
      console.warn(`Blocked unauthorized IPC send on channel: ${channel}`);
    }
  },
  invoke: (channel, data) => {
    if (validInvokeChannels.includes(channel)) {
      return ipcRenderer.invoke(channel, data);
    } else {
      console.warn(`Blocked unauthorized IPC invoke on channel: ${channel}`);
      return Promise.reject(new Error(`Blocked unauthorized IPC invoke on channel: ${channel}`));
    }
  },
  on: (channel, func) => {
    if (validReceiveChannels.includes(channel)) {
      // Deliberately strip event as it includes `sender` 
      const subscription = (_event, ...args) => func(...args);
      ipcRenderer.on(channel, subscription);
      
      // Return a cleanup function
      return () => {
        ipcRenderer.removeListener(channel, subscription);
      };
    } else {
      console.warn(`Blocked unauthorized IPC listener on channel: ${channel}`);
      return () => {};
    }
  },
  // Expose specific removeListener if needed, but the 'on' returns a cleanup function which is safer pattern for React/frontend
  // However, existing code uses ipcRenderer.removeListener pattern?
  // We'll expose a wrapper.
  removeListener: (channel, func) => {
    if (validReceiveChannels.includes(channel)) {
        ipcRenderer.removeListener(channel, func);
    }
  },
  // Platform info that was previously accessed via process
  platform: process.platform,
  isWayland: process.platform === 'linux' && !!(process.env.WAYLAND_DISPLAY || (process.env.XDG_SESSION_TYPE && process.env.XDG_SESSION_TYPE.toLowerCase() === 'wayland')),
  
  // Specific expose for debug/logging if needed
  log: (msg) => console.log(msg)
});
