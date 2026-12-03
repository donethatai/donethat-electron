/**
 * Runs chosen top-level pieces of main.js in a sandbox, so tests can call them.
 *
 * Requiring main.js starts the whole app, so each piece is cut out instead: a
 * top-level `function name(` declaration, or an `ipcMain.on/handle('channel', ...)`
 * registration, from its first line to the next line that starts with `}`
 * (main.js keeps both at column 0). The pieces run in a fresh context whose
 * globals are the ones the test passes, so everything a piece reads (stateManager,
 * overlayWindow, other functions) is the test's to set and to replace later.
 *
 * Handlers in main.js often swallow errors, so a piece missing a global can fail
 * quietly: pair every "nothing happens" assertion with one where something does.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MAIN_JS = path.join(__dirname, '..', '..', 'main.js');

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cutTopLevel(lines, startPattern, label) {
  const start = lines.findIndex((line) => startPattern.test(line));
  if (start === -1) throw new Error(`main.js has no top-level ${label}`);
  const end = lines.findIndex((line, index) => index > start && line.startsWith('}'));
  if (end === -1) throw new Error(`main.js: no end found for ${label}`);
  return lines.slice(start, end + 1).join('\n');
}

/**
 * @param {{functions?: string[], ipc?: string[]}} pieces
 * @param {object} globals  becomes the sandbox's global object
 * @returns {{sandbox: object, handlers: Record<string, Function>}}
 *   `sandbox` holds the loaded functions; `handlers` the ipcMain handlers by channel.
 */
function loadMainJs({ functions = [], ipc = [] } = {}, globals = {}) {
  const lines = fs.readFileSync(MAIN_JS, 'utf8').split('\n');
  const handlers = {};
  const register = (channel, handler) => { handlers[channel] = handler; };
  const sandbox = vm.createContext({
    console: { log() {}, info() {}, warn() {}, error() {} },
    ipcMain: { on: register, handle: register },
    ...globals
  });
  const code = [
    ...functions.map((name) => cutTopLevel(lines, new RegExp(`^(async )?function ${escapeRegExp(name)}\\(`), `function ${name}`)),
    ...ipc.map((channel) => cutTopLevel(lines, new RegExp(`^ipcMain\\.(on|handle)\\('${escapeRegExp(channel)}'`), `ipcMain handler '${channel}'`))
  ].join('\n\n');
  vm.runInContext(code, sandbox, { filename: 'main.js (sandboxed pieces)' });
  return { sandbox, handlers };
}

/**
 * Runs a preload script (path relative to the repo root) with a fake electron and
 * returns what it exposes to its page, plus the fake ipcRenderer.
 * `ipcRenderer.sent` lists [channel, payload] for send/sendToHost/invoke calls;
 * `ipcRenderer.emit(channel, payload)` delivers a message from the host.
 * `window` (for scripts that post to their page) is the test's to pass.
 */
function loadPreload(relativePath, { window = undefined } = {}) {
  const sent = [];
  const listeners = {};
  const ipcRenderer = {
    sent,
    send: (channel, payload) => sent.push([channel, payload]),
    sendToHost: (channel, payload) => sent.push([channel, payload]),
    invoke: (channel, payload) => { sent.push([channel, payload]); return Promise.resolve(null); },
    on: (channel, listener) => { (listeners[channel] = listeners[channel] || []).push(listener); },
    removeListener: () => {},
    emit: (channel, payload) => (listeners[channel] || []).forEach((listener) => listener({}, payload))
  };
  const exposed = {};
  const fakeModules = {
    electron: { ipcRenderer, contextBridge: { exposeInMainWorld: (name, api) => { exposed[name] = api; } } },
    '@sentry/electron/preload': {}
  };
  const file = path.join(__dirname, '..', '..', relativePath);
  const fileRequire = (id) => {
    if (id in fakeModules) return fakeModules[id];
    return require(id.startsWith('.') ? path.resolve(path.dirname(file), id) : id);
  };
  const run = new Function('require', 'module', 'exports', 'window', 'process', 'console', fs.readFileSync(file, 'utf8'));
  const module = { exports: {} };
  run(fileRequire, module, module.exports, window, process, { log() {}, info() {}, warn() {}, error() {} });
  return { exposed, ipcRenderer };
}

module.exports = { loadMainJs, loadPreload };
