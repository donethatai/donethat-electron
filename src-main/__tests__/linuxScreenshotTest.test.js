/**
 * The setup flow's Linux screen capture test: one run at a time, and only a
 * fixed category reaches the web page.
 */

const mockSpawns = [];

jest.mock('child_process', () => ({
  spawn: jest.fn(() => {
    const { EventEmitter } = require('events');
    const child = new EventEmitter();
    child.pid = 5000 + mockSpawns.length;
    mockSpawns.push(child);
    return child;
  })
}));
jest.mock('electron-log', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('electron-store', () => ({
  __esModule: true,
  default: jest.fn(() => ({ get: jest.fn(() => 'my-shot --to %s'), set: jest.fn() }))
}));
jest.mock('../screenCaptureSemaphore', () => ({ getScreenSources: jest.fn() }));
jest.mock('../telemetry', () => ({ recordPermissionCheck: jest.fn(), recordSignal: jest.fn() }));
jest.mock('electron', () => ({
  nativeImage: { createFromBuffer: jest.fn() },
  ipcMain: { on: jest.fn(), handle: jest.fn() },
  shell: { openExternal: jest.fn() },
  app: { getPath: jest.fn(() => '/tmp/test-user-data') },
  systemPreferences: { getMediaAccessStatus: jest.fn() }
}));

const {
  categorizeScreenshotTestError,
  createScreenshotTestGate,
  SCREENSHOT_TEST_ERRORS
} = require('../linuxScreenshotTest');

describe('error categories', () => {
  test('command not found, timeout, anything else', () => {
    expect(categorizeScreenshotTestError(Object.assign(new Error('exited with code 127'), { exitCode: 127 }))).toBe('command-not-found');
    expect(categorizeScreenshotTestError(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }))).toBe('command-not-found');
    expect(categorizeScreenshotTestError(Object.assign(new Error('timed out'), { timedOut: true }))).toBe('timeout');
    expect(categorizeScreenshotTestError(Object.assign(new Error('/home/me/bin/shot -f "/tmp/x.png" failed'), { exitCode: 1 }))).toBe('failed');
    expect(categorizeScreenshotTestError(null)).toBe('failed');
  });

  test('every category is a fixed token, never text from the command', () => {
    for (const category of SCREENSHOT_TEST_ERRORS) expect(category).toMatch(/^[a-z-]+$/);
  });
});

describe('test gate', () => {
  test('requests while a run is going share it', async () => {
    let finish;
    const run = jest.fn(() => new Promise((resolve) => { finish = resolve; }));
    const test = createScreenshotTestGate({ run });
    const first = test();
    const second = test();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    finish({ success: true });
    await expect(first).resolves.toEqual({ success: true });
    await expect(second).resolves.toEqual({ success: true });
  });

  test('once a run is over, the next request runs again', async () => {
    const run = jest.fn()
      .mockResolvedValueOnce({ success: false, error: 'command-not-found' })
      .mockResolvedValueOnce({ success: true });
    const test = createScreenshotTestGate({ run });
    await expect(test()).resolves.toEqual({ success: false, error: 'command-not-found' });
    await expect(test()).resolves.toEqual({ success: true });
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('a run that throws answers "failed"', async () => {
    const test = createScreenshotTestGate({ run: () => { throw new Error('/secret/path'); } });
    await expect(test()).resolves.toEqual({ success: false, error: 'failed' });
  });
});

describe('the setup flow handler', () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  let testSaved;

  beforeAll(() => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const { ipcMain } = require('electron');
    require('../captureScreenshots').initScreenCapturePermissionHandling(
      { webContents: { send: jest.fn() } },
      { hasScreenCapturePermission: () => true, updateScreenCapturePermission: jest.fn() },
      jest.fn(),
      jest.fn()
    );
    testSaved = ipcMain.handle.mock.calls.find(([channel]) => channel === 'linux-screenshot:test-saved')[1];
  });

  afterAll(() => {
    Object.defineProperty(process, 'platform', platformDescriptor);
  });

  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const loadErrors = () => require('electron-log').error.mock.calls
    .filter(([message]) => message === 'Error loading Linux screenshot command:').length;

  // Jest cannot load the saved command (a dynamic import), so a run here fails
  // with "Invalid command provided" in its message; the page must not see it.
  test('the page gets only a success flag and a category, never the message', async () => {
    const answer = await testSaved();
    expect(answer).toEqual({ success: false, error: 'failed' });
  });

  test('a second request during a run shares it instead of starting another', async () => {
    const before = loadErrors();
    const answers = await Promise.all([testSaved(), testSaved()]);
    expect(answers).toEqual([{ success: false, error: 'failed' }, { success: false, error: 'failed' }]);
    expect(loadErrors()).toBe(before + 1);

    await testSaved();
    expect(loadErrors()).toBe(before + 2);
  });

  test.each([
    [1, 'failed'],
    [127, 'command-not-found']
  ])('a command that exits %s is categorized as "%s"', async (code, reason) => {
    const { ipcMain } = require('electron');
    const testCommand = ipcMain.handle.mock.calls.find(([channel]) => channel === 'test-linux-screenshot-command')[1];
    const answer = testCommand({}, 'my-shot --to %s');
    await flush();
    mockSpawns[mockSpawns.length - 1].emit('exit', code, null);
    await expect(answer).resolves.toMatchObject({ success: false, reason });
  });
});
