/**
 * The dashboard's side of Finish Day: it asks main to pause on click and to
 * undo the pause on every exit without a submit. A run that ended while its
 * draft was still being generated (Setup opened, sign-out) must not open the
 * review afterwards, with recording already running again.
 */

function fakeElement() {
  const listeners = {};
  const classes = new Set();
  return {
    listeners,
    classes,
    disabled: false,
    style: {},
    textContent: '',
    innerHTML: '',
    value: '',
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      toggle: (name, force) => (force === undefined ? (classes.has(name) ? classes.delete(name) : classes.add(name)) : force ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name)
    },
    addEventListener: (type, listener) => { (listeners[type] = listeners[type] || []).push(listener); },
    appendChild: () => {},
    querySelector: () => null,
    querySelectorAll: () => [],
    setAttribute: () => {}
  };
}

describe('Finish Day in the dashboard', () => {
  let dashboard;
  let elements;
  let sent;
  let drafts;
  let saves;
  let banners;

  beforeEach(() => {
    sent = [];
    drafts = [];
    saves = [];
    banners = [];
    elements = {
      generateSummaryBtn: fakeElement(),
      summaryOverlay: fakeElement(),
      summaryCancelBtn: fakeElement(),
      summaryCloseBtn: fakeElement(),
      summarySubmitBtn: fakeElement(),
      summaryCommentInput: fakeElement(),
      summaryCustomInput: fakeElement(),
      summaryCustomTimeInput: fakeElement(),
      summaryAddCustomBtn: fakeElement()
    };
    elements.summaryOverlay.classes.add('hidden');
    global.window = {
      electronAPI: { send: (channel, payload) => sent.push([channel, payload]), invoke: async () => null, on: () => {} }
    };
    global.document = {
      getElementById: (id) => elements[id] || null,
      createElement: () => fakeElement(),
      createDocumentFragment: () => fakeElement(),
      addEventListener: () => {}
    };
    jest.isolateModules(() => {
      jest.doMock('firebase/functions', () => ({
        httpsCallable: (_functions, name) => () => new Promise((resolve, reject) => {
          (name === 'generateRawSummary' ? drafts : saves).push({ resolve, reject });
        })
      }));
      jest.doMock('../../src/firebase.js', () => ({ functions: {} }));
      jest.doMock('../../src/analytics.js', () => ({ logAnalyticsEvent: () => {} }));
      jest.doMock('../../src/app-state.js', () => ({ getIsPaused: () => false }));
      jest.doMock('../../src/notify.js', () => ({ showBanner: (message) => banners.push(message) }));
      jest.doMock('../../src/summary-headline.js', () => ({ formatSummaryHeadline: () => 'Today' }));
      dashboard = require('../../src/dashboard.js');
    });
  });

  afterEach(() => {
    delete global.window;
    delete global.document;
  });

  const click = () => elements.generateSummaryBtn.listeners.click.forEach((listener) => listener());
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const draft = { data: { summaryId: 's1', period: { start: 1, end: 2 }, summaryTasks: [{ taskId: 't1', title: 'Work', minutes: 30 }], projects: [] } };
  const submit = () => elements.summarySubmitBtn.listeners.click.forEach((listener) => listener());
  const submitted = () => sent.filter(([channel]) => channel === 'summarySubmitted').map(([, payload]) => payload);

  test('a submit tells main which period the summary covered', async () => {
    click();
    drafts[0].resolve(draft);
    await flush();
    submit();
    saves[0].resolve({ data: {} });
    await flush();
    expect(submitted()).toEqual([expect.objectContaining({ lastSummaryPeriodEnd: 2 })]);
  });

  const restores = () => sent.filter(([channel]) => channel === 'finishDay:restorePause');

  async function submitting() {
    click();
    drafts[0].resolve(draft);
    await flush();
    submit();
    sent.length = 0;
  }

  test.each(['summaryCancelBtn', 'summaryCloseBtn'])('%s does nothing while a submit is saved', async (button) => {
    await submitting();
    expect(elements[button].disabled).toBe(true);
    elements[button].listeners.click.forEach((listener) => listener());
    expect(restores()).toEqual([]);
    expect(elements.summaryOverlay.classes.has('hidden')).toBe(false);

    saves[0].resolve({ data: {} });
    await flush();
    expect(submitted()).toEqual([expect.objectContaining({ lastSummaryPeriodEnd: 2 })]);
    expect(elements[button].disabled).toBe(false);
  });

  test('Setup opening during a submit leaves the run to the submit', async () => {
    await submitting();
    dashboard.resetSummaryState();
    expect(restores()).toEqual([]);

    saves[0].resolve({ data: {} });
    await flush();
    expect(submitted()).toEqual([expect.objectContaining({ lastSummaryPeriodEnd: 2 })]);
    expect(elements.generateSummaryBtn.disabled).toBe(false);
  });

  test('Setup opening during a submit that then fails undoes the pause', async () => {
    await submitting();
    dashboard.resetSummaryState();
    saves[0].reject(new Error('offline'));
    await flush();
    expect(restores()).toHaveLength(1);
    expect(submitted()).toEqual([]);
    expect(banners).toHaveLength(1);
    expect(elements.generateSummaryBtn.disabled).toBe(false);
  });

  test('a failed submit with the review still open can be cancelled', async () => {
    await submitting();
    saves[0].reject(new Error('offline'));
    await flush();
    expect(restores()).toEqual([]);
    elements.summaryCancelBtn.listeners.click.forEach((listener) => listener());
    expect(restores()).toHaveLength(1);
  });

  const reviewControls = () => ({
    submit: elements.summarySubmitBtn.disabled,
    cancel: elements.summaryCancelBtn.disabled,
    close: elements.summaryCloseBtn.disabled
  });
  const ENABLED = { submit: false, cancel: false, close: false };
  const DISABLED = { submit: true, cancel: true, close: true };

  async function openReview(index) {
    click();
    drafts[index].resolve(draft);
    await flush();
  }

  test('Submit only saves once while a save is in flight', async () => {
    await submitting();
    submit();
    expect(saves).toHaveLength(1);
    expect(reviewControls()).toEqual(DISABLED);
  });

  test('sign-out during a submit gives the controls back at once', async () => {
    await submitting();
    dashboard.resetSummaryState({ signedOut: true });
    expect(reviewControls()).toEqual(ENABLED);
    expect(elements.summarySubmitBtn.textContent).toBe('Submit');
    expect(elements.generateSummaryBtn.disabled).toBe(false);
  });

  test.each([
    ['succeeds', (save) => save.resolve({ data: {} })],
    ['fails', (save) => save.reject(new Error('offline'))]
  ])('an old submit that %s after sign-out leaves the next run\'s review alone', async (_label, settle) => {
    await submitting();
    dashboard.resetSummaryState({ signedOut: true });

    // Signed in again, a new review is open and being submitted.
    await openReview(1);
    expect(reviewControls()).toEqual(ENABLED);
    submit();
    expect(reviewControls()).toEqual(DISABLED);

    settle(saves[0]);
    await flush();
    expect(reviewControls()).toEqual(DISABLED);
    expect(submitted()).toEqual([]);
    expect(banners).toEqual([]);

    saves[1].resolve({ data: {} });
    await flush();
    expect(submitted()).toHaveLength(1);
    expect(reviewControls()).toEqual(ENABLED);
  });

  test('an old submit that settles after sign-out leaves an open, idle review alone', async () => {
    await submitting();
    dashboard.resetSummaryState({ signedOut: true });
    await openReview(1);
    saves[0].reject(new Error('offline'));
    await flush();
    expect(reviewControls()).toEqual(ENABLED);
    expect(elements.summaryOverlay.classes.has('hidden')).toBe(false);
    elements.summaryCancelBtn.listeners.click.forEach((listener) => listener());
    expect(restores()).toHaveLength(1);
  });

  test('a submit that completes after sign-out tells main nothing', async () => {
    click();
    drafts[0].resolve(draft);
    await flush();
    submit();
    dashboard.resetSummaryState({ signedOut: true });
    saves[0].resolve({ data: {} });
    await flush();
    expect(submitted()).toEqual([]);
  });

  test('a submit that fails after sign-out shows nothing', async () => {
    click();
    drafts[0].resolve(draft);
    await flush();
    submit();
    dashboard.resetSummaryState({ signedOut: true });
    saves[0].reject(new Error('offline'));
    await flush();
    expect(banners).toEqual([]);
  });

  test('the click asks main for the review pause, and the draft opens the review', async () => {
    click();
    expect(sent).toContainEqual(['pauseUntilTomorrow', { source: 'finish-day' }]);
    expect(elements.generateSummaryBtn.disabled).toBe(true);

    drafts[0].resolve(draft);
    await flush();
    expect(elements.summaryOverlay.classes.has('hidden')).toBe(false);
  });

  test('cancelling the review asks main to undo the pause', async () => {
    click();
    drafts[0].resolve(draft);
    await flush();
    sent.length = 0;
    elements.summaryCancelBtn.listeners.click.forEach((listener) => listener());
    expect(sent).toEqual([['finishDay:restorePause', undefined]]);
    expect(elements.generateSummaryBtn.disabled).toBe(false);
  });

  test('a draft that arrives after its run ended does not open the review', async () => {
    click();
    // Setup opened while the draft was generated.
    dashboard.resetSummaryState();
    expect(sent).toContainEqual(['finishDay:restorePause', undefined]);
    sent.length = 0;

    drafts[0].resolve(draft);
    await flush();
    expect(elements.summaryOverlay.classes.has('hidden')).toBe(true);
    expect(sent).toEqual([]);
    expect(banners).toEqual([]);
  });

  test('a failed draft after its run ended shows nothing either', async () => {
    click();
    dashboard.resetSummaryState({ signedOut: true });
    sent.length = 0;

    drafts[0].reject(new Error('offline'));
    await flush();
    expect(sent).toEqual([]);
    expect(banners).toEqual([]);
  });

  const typeIntoReview = () => {
    elements.summaryCommentInput.value = 'a comment';
    elements.summaryCustomInput.value = 'a custom task';
    elements.summaryCustomTimeInput.value = '1.5';
  };
  const reviewInputs = () => [
    elements.summaryCommentInput.value,
    elements.summaryCustomInput.value,
    elements.summaryCustomTimeInput.value
  ];

  test('sign-out empties the review\'s comment and custom task fields', async () => {
    click();
    drafts[0].resolve(draft);
    await flush();
    typeIntoReview();
    dashboard.resetSummaryState({ signedOut: true });
    expect(reviewInputs()).toEqual(['', '', '']);
  });

  test('a new run starts with empty comment and custom task fields', async () => {
    typeIntoReview();
    click();
    expect(reviewInputs()).toEqual(['', '', '']);
    expect(elements.summaryAddCustomBtn.disabled).toBe(true);
  });

  test('a new run after an ended one works normally', async () => {
    click();
    dashboard.resetSummaryState();
    click();
    expect(drafts).toHaveLength(2);

    drafts[0].resolve(draft);
    await flush();
    expect(elements.summaryOverlay.classes.has('hidden')).toBe(true);
    drafts[1].resolve(draft);
    await flush();
    expect(elements.summaryOverlay.classes.has('hidden')).toBe(false);
  });
});
