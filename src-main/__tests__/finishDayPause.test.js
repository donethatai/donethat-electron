const {
  FINISH_DAY_OUTCOMES,
  shouldPauseForFinishDay,
  shouldRestoreAfterFinishDay
} = require('../../src/finish-day-pause');
const { canRestoreFinishDayPause } = require('../finishDayPause');

describe('Finish day pause (renderer)', () => {
  test('pauses only when recording is running', () => {
    expect(shouldPauseForFinishDay({ rendererPaused: false })).toBe(true);
    expect(shouldPauseForFinishDay({ rendererPaused: true })).toBe(false);
  });

  test('a submitted summary keeps the pause', () => {
    expect(shouldRestoreAfterFinishDay({
      pausedForFinishDay: true,
      outcome: FINISH_DAY_OUTCOMES.SUBMITTED
    })).toBe(false);
  });

  test('signing out does not undo the pause (main drops it on logout)', () => {
    expect(shouldRestoreAfterFinishDay({
      pausedForFinishDay: true,
      outcome: FINISH_DAY_OUTCOMES.SIGNED_OUT
    })).toBe(false);
  });

  test.each([
    FINISH_DAY_OUTCOMES.CANCELLED,
    FINISH_DAY_OUTCOMES.EMPTY,
    FINISH_DAY_OUTCOMES.ERROR
  ])('%s undoes the pause Finish day set', (outcome) => {
    expect(shouldRestoreAfterFinishDay({ pausedForFinishDay: true, outcome })).toBe(true);
  });

  test.each(Object.values(FINISH_DAY_OUTCOMES))('%s leaves a pause that was already there', (outcome) => {
    expect(shouldRestoreAfterFinishDay({ pausedForFinishDay: false, outcome })).toBe(false);
  });
});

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
