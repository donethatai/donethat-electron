/**
 * The setup flow's Linux screen capture test: one run at a time, at most one
 * run every 5 seconds, and only a fixed category reaches the web page.
 */

const fs = require('fs');
const path = require('path');
const {
  categorizeScreenshotTestError,
  createScreenshotTestGate,
  SCREENSHOT_TEST_COOLDOWN_MS,
  SCREENSHOT_TEST_ERRORS
} = require('../linuxScreenshotTest');

const ROOT = path.join(__dirname, '..', '..');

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
    const test = createScreenshotTestGate({ run, now: () => 0 });
    const first = test();
    const second = test();
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);
    finish({ success: true });
    await expect(first).resolves.toEqual({ success: true });
    await expect(second).resolves.toEqual({ success: true });
  });

  test('within 5 seconds of a run the last answer is repeated, after that it runs again', async () => {
    let clock = 0;
    const run = jest.fn()
      .mockResolvedValueOnce({ success: false, error: 'command-not-found' })
      .mockResolvedValueOnce({ success: true });
    const test = createScreenshotTestGate({ run, now: () => clock });
    expect(SCREENSHOT_TEST_COOLDOWN_MS).toBe(5000);

    await expect(test()).resolves.toEqual({ success: false, error: 'command-not-found' });
    clock = 4999;
    await expect(test()).resolves.toEqual({ success: false, error: 'command-not-found' });
    expect(run).toHaveBeenCalledTimes(1);
    clock = 5000;
    await expect(test()).resolves.toEqual({ success: true });
    expect(run).toHaveBeenCalledTimes(2);
  });

  test('a run that throws answers "failed"', async () => {
    const test = createScreenshotTestGate({ run: () => { throw new Error('/secret/path'); }, now: () => 0 });
    await expect(test()).resolves.toEqual({ success: false, error: 'failed' });
  });
});

describe('wiring', () => {
  test('the setup flow handler goes through the gate and returns no message', () => {
    const source = fs.readFileSync(path.join(ROOT, 'src-main', 'captureScreenshots.js'), 'utf8');
    const handler = source.slice(source.indexOf("ipcMain.handle('linux-screenshot:test-saved'"), source.indexOf('async function testLinuxScreenshotCommand'));
    expect(handler).toContain('return testSavedLinuxScreenshotCommand();');
    expect(handler).toContain("return { success: false, error: result.reason || 'failed' };");
    expect(handler).not.toMatch(/message:/);
  });
});
