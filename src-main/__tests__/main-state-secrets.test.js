require('./mocks');

jest.mock('../processLocal', () => ({
  resetLLMModels: jest.fn()
}));

const { resetMocks, mockStore, mockIpcMain, mockSafeStorage } = require('./mocks');

let mainStateModule;
let state;

function getIpcHandleHandler(channel) {
  const registration = mockIpcMain.handle.mock.calls.find((call) => call[0] === channel);
  return registration ? registration[1] : null;
}

async function initState() {
  state = await mainStateModule.initState({
    checkRecording: jest.fn(),
    navigateToView: jest.fn(),
    mainWindow: {
      webContents: { send: jest.fn() },
      show: jest.fn(),
      focus: jest.fn(),
      isDestroyed: () => false
    },
    overlayWindow: null
  });
}

beforeEach(async () => {
  resetMocks();

  if (state) {
    try {
      state.stopStateValidation?.();
      state.cleanupOnQuit?.();
    } catch (_) {}
    state = null;
  }

  if (!mainStateModule) {
    mainStateModule = require('../main-state');
  }
});

afterEach(() => {
  try {
    state?.stopStateValidation?.();
    state?.cleanupOnQuit?.();
  } catch (_) {}
});

describe('local processing secret storage', () => {
  test('returns local processing summary without decrypting stored secrets', async () => {
    mockStore.store = {
      geminiApiKey: 'safe:' + Buffer.from('enc:gemini-key', 'utf8').toString('base64'),
      geminiApiKeySource: 'user',
      openaiCompatibleConfig: {
        endpoint: 'https://local.example/v1',
        model: 'gpt-local',
        apiKey: 'safe:' + Buffer.from('enc:openai-key', 'utf8').toString('base64')
      },
      openaiCompatibleApiKeySource: 'managed'
    };

    await initState();

    const summary = await mainStateModule.getLocalProcessingState();

    expect(summary).toEqual({
      success: true,
      state: {
        gemini: {
          hasKey: true,
          keySource: 'user'
        },
        openAICompatible: {
          endpoint: 'https://local.example/v1',
          model: 'gpt-local',
          hasApiKey: true,
          keySource: 'managed'
        },
        bundled: {
          enabled: false
        }
      }
    });
    expect(mockSafeStorage.decryptString).not.toHaveBeenCalled();
  });

  test('preserves the existing encrypted OpenAI-compatible key without decrypting it', async () => {
    const encryptedKey = 'safe:' + Buffer.from('enc:openai-key', 'utf8').toString('base64');
    mockStore.store = {
      openaiCompatibleConfig: {
        endpoint: 'https://old.example/v1',
        model: 'old-model',
        apiKey: encryptedKey
      },
      openaiCompatibleApiKeySource: 'user'
    };

    await initState();

    const saveHandler = getIpcHandleHandler('save-openai-compatible-config');
    const result = await saveHandler({}, {
      endpoint: 'https://new.example/v1',
      model: 'new-model',
      preserveApiKey: true
    });

    expect(result).toEqual({ success: true });
    expect(mockStore.store.openaiCompatibleConfig).toEqual({
      endpoint: 'https://new.example/v1',
      model: 'new-model',
      apiKey: encryptedKey
    });
    expect(mockStore.store.openaiCompatibleApiKeySource).toBe('user');
    expect(mockSafeStorage.decryptString).not.toHaveBeenCalled();
  });

  test('migrates a legacy Gemini key when it is first decrypted', async () => {
    mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);
    const { encryptData } = require('../encryption');
    const legacyKey = encryptData('legacy-gemini-key');
    mockSafeStorage.isEncryptionAvailable.mockReturnValue(true);

    mockStore.store = {
      geminiApiKey: legacyKey
    };

    await initState();

    const result = await mainStateModule.getGeminiApiKey();

    expect(result).toEqual({ success: true, apiKey: 'legacy-gemini-key' });
    expect(mockStore.store.geminiApiKey.startsWith('safe:')).toBe(true);
    expect(mockStore.store.geminiApiKey).not.toBe(legacyKey);
    expect(mockSafeStorage.encryptString).toHaveBeenCalledWith('legacy-gemini-key');
  });

  test('migrates a legacy OpenAI-compatible key when it is first decrypted', async () => {
    mockSafeStorage.isEncryptionAvailable.mockReturnValue(false);
    const { encryptData } = require('../encryption');
    const legacyKey = encryptData('legacy-openai-key');
    mockSafeStorage.isEncryptionAvailable.mockReturnValue(true);

    mockStore.store = {
      openaiCompatibleConfig: {
        endpoint: 'https://local.example/v1',
        model: 'legacy-model',
        apiKey: legacyKey
      }
    };

    await initState();

    const result = await mainStateModule.getOpenAICompatibleConfig();

    expect(result).toEqual({
      success: true,
      config: {
        endpoint: 'https://local.example/v1',
        model: 'legacy-model',
        apiKey: 'legacy-openai-key'
      }
    });
    expect(mockStore.store.openaiCompatibleConfig.apiKey.startsWith('safe:')).toBe(true);
    expect(mockStore.store.openaiCompatibleConfig.apiKey).not.toBe(legacyKey);
    expect(mockSafeStorage.encryptString).toHaveBeenCalledWith('legacy-openai-key');
  });
});

describe('own LLM settings belong to one account', () => {
  const encrypted = (value) => 'safe:' + Buffer.from(`enc:${value}`, 'utf8').toString('base64');
  const idToken = (uid) => `h.${Buffer.from(JSON.stringify({ user_id: uid })).toString('base64url')}.s`;
  const event = { sender: { getOwnerBrowserWindow: () => null } };

  function sendIpc(channel, payload) {
    const registration = mockIpcMain.on.mock.calls.filter((call) => call[0] === channel).pop();
    registration[1](event, payload);
  }

  function storedOwnLlmSettings(owner) {
    return {
      geminiApiKey: encrypted('gemini-key'),
      geminiApiKeySource: 'user',
      openaiCompatibleConfig: { endpoint: 'https://llm.example/v1', model: 'm', apiKey: encrypted('openai-key') },
      openaiCompatibleApiKeySource: 'user',
      'localProcessing.bundled': { enabled: true },
      ...(owner ? { localProcessingOwnerUid: owner } : {})
    };
  }

  afterEach(async () => {
    sendIpc('logout');
    await getIpcHandleHandler('clear-gemini-api-key')({});
    await getIpcHandleHandler('clear-openai-compatible-config')({});
  });

  test('another account signing in finds none of them, and they are deleted', async () => {
    mockStore.store = storedOwnLlmSettings('user-a');
    await initState();

    sendIpc('login', idToken('user-b'));

    for (const key of ['geminiApiKey', 'geminiApiKeySource', 'openaiCompatibleConfig', 'openaiCompatibleApiKeySource', 'localProcessing.bundled']) {
      expect(mockStore.store[key]).toBeUndefined();
    }
    expect(mockStore.store.localProcessingOwnerUid).toBe('user-b');
    const { state: summary } = mainStateModule.getLocalProcessingState();
    expect(summary.gemini.hasKey).toBe(false);
    expect(summary.openAICompatible.endpoint).toBeNull();
    expect(summary.bundled.enabled).toBe(false);
    expect(await mainStateModule.getGeminiApiKey()).toEqual({ success: true, apiKey: null });
    expect(await mainStateModule.getOpenAICompatibleConfig()).toEqual({ success: true, config: null });
  });

  test('the account that saved them keeps them across sign-ins', async () => {
    mockStore.store = storedOwnLlmSettings('user-a');
    await initState();

    sendIpc('login', idToken('user-a'));
    sendIpc('logout');
    sendIpc('login', idToken('user-a'));

    expect(mockStore.store.geminiApiKey).toBe(encrypted('gemini-key'));
    expect(mockStore.store.openaiCompatibleConfig.endpoint).toBe('https://llm.example/v1');
    expect(mockStore.store['localProcessing.bundled']).toEqual({ enabled: true });
  });

  test('settings saved before owners were recorded go to the first account that signs in', async () => {
    mockStore.store = storedOwnLlmSettings(null);
    await initState();

    sendIpc('login', idToken('user-a'));

    expect(mockStore.store.localProcessingOwnerUid).toBe('user-a');
    expect(mockStore.store.geminiApiKey).toBe(encrypted('gemini-key'));
  });

  test('saving a key records the signed-in account as their owner', async () => {
    mockStore.store = { localProcessingOwnerUid: 'someone-else' };
    await initState();
    sendIpc('login', idToken('user-a'));

    await getIpcHandleHandler('save-gemini-api-key')({}, 'new-key');

    expect(mockStore.store.localProcessingOwnerUid).toBe('user-a');
    expect(await mainStateModule.getGeminiApiKey()).toEqual({ success: true, apiKey: 'new-key' });
  });

  test('the organization\'s endpoint and model go when it stops managing them; the user\'s key stays', async () => {
    mockStore.store = {
      openaiCompatibleConfig: { endpoint: 'https://mine.example/v1', model: 'mine', apiKey: encrypted('my-key') },
      openaiCompatibleApiKeySource: 'user'
    };
    await initState();
    sendIpc('login', idToken('user-a'));

    sendIpc('apply-managed-app-settings', {
      localProcessing: { openAICompatible: { endpoint: 'https://org.example/v1', model: 'org-model' } }
    });
    expect(mockStore.store.openaiCompatibleConfig.endpoint).toBe('https://org.example/v1');
    expect(mockStore.store.openaiCompatibleManagedFields).toEqual({ endpoint: true, model: true });

    sendIpc('apply-managed-app-settings', null);

    expect(mockStore.store.openaiCompatibleConfig).toEqual({ endpoint: null, model: null, apiKey: encrypted('my-key') });
    expect(mockStore.store.openaiCompatibleManagedFields).toBeUndefined();
    expect((await mainStateModule.getOpenAICompatibleConfig()).config.endpoint).toBeNull();
  });

  test('a fully managed config is removed entirely once it is no longer managed', async () => {
    await initState();
    sendIpc('login', idToken('user-a'));

    sendIpc('apply-managed-app-settings', {
      localProcessing: { openAICompatible: { endpoint: 'https://org.example/v1', model: 'org-model', apiKey: 'org-key' } }
    });
    expect(mockStore.store.openaiCompatibleApiKeySource).toBe('managed');

    sendIpc('apply-managed-app-settings', null);

    expect(mockStore.store.openaiCompatibleConfig).toBeUndefined();
    expect(mockStore.store.openaiCompatibleApiKeySource).toBeUndefined();
    expect(await mainStateModule.getOpenAICompatibleConfig()).toEqual({ success: true, config: null });
  });
});

describe('save capture data does not outlive its account or its organization', () => {
  const event = { sender: { getOwnerBrowserWindow: () => null } };
  function sendIpc(channel, payload) {
    const registration = mockIpcMain.on.mock.calls.filter((call) => call[0] === channel).pop();
    registration[1](event, payload);
  }

  test('values the organization set are put back when it stops managing them', async () => {
    await initState();
    sendIpc('apply-managed-app-settings', { capture: { saveCaptureData: { enabled: true, path: '/org/dumps' } } });
    expect(mockStore.store.saveCaptureDataToFolder).toBe(true);
    expect(mockStore.store.saveCaptureDataPath).toBe('/org/dumps');

    sendIpc('apply-managed-app-settings', null);

    expect(mockStore.store.saveCaptureDataToFolder).toBe(false);
    expect(mockStore.store.saveCaptureDataPath).toBeUndefined();
    expect(mockStore.store.saveCaptureDataManagedFields).toBeUndefined();
  });

  test('values the user set stay when nothing was managed', async () => {
    mockStore.store = { saveCaptureDataToFolder: true, saveCaptureDataPath: '/mine' };
    await initState();
    sendIpc('apply-managed-app-settings', null);
    expect(mockStore.store.saveCaptureDataToFolder).toBe(true);
    expect(mockStore.store.saveCaptureDataPath).toBe('/mine');
  });

  test('sign-out turns saving off and forgets the folder', async () => {
    mockStore.store = { saveCaptureDataToFolder: true, saveCaptureDataPath: '/mine' };
    await initState();
    sendIpc('logout');
    expect(mockStore.store.saveCaptureDataToFolder).toBe(false);
    expect(mockStore.store.saveCaptureDataPath).toBeUndefined();
  });
});
