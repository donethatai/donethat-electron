const { canRestoreFinishDayPause } = require('../finishDayPause');

describe('Finish day pause (main)', () => {
  const hold = { previousManualOverride: false };

  test('restores only its own, still-current pause', () => {
    expect(canRestoreFinishDayPause({ hold, paused: true, reason: 'pause-today' })).toBe(true);
  });

  test('not after the hold was dropped by another pause change', () => {
    expect(canRestoreFinishDayPause({ hold: null, paused: true, reason: 'pause-today' })).toBe(false);
  });

  test('not when the pause is a work-hours or manual pause', () => {
    expect(canRestoreFinishDayPause({ hold, paused: true, reason: 'workday-start' })).toBe(false);
    expect(canRestoreFinishDayPause({ hold, paused: true, reason: null })).toBe(false);
  });

  test('not when nothing is paused', () => {
    expect(canRestoreFinishDayPause({ hold, paused: false, reason: 'pause-today' })).toBe(false);
  });
});
