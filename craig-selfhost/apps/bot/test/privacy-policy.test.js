const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

function loadPrivacyWithStore(initial = {}) {
  const store = new Map(Object.entries(initial));
  const redisPath = require.resolve('../dist/redis.js');
  const privacyPath = require.resolve('../dist/privacy.js');
  delete require.cache[privacyPath];
  require.cache[redisPath] = {
    id: redisPath,
    filename: redisPath,
    loaded: true,
    exports: {
      client: {
        async get(key) { return store.has(key) ? store.get(key) : null; },
        async set(key, value) { store.set(key, value); return 'OK'; },
        async del(key) { return store.delete(key) ? 1 : 0; }
      }
    }
  };
  return { privacy: require('../dist/privacy.js'), store };
}

test('transcription opt-out is enforced by the real privacy module', async () => {
  const guildId = 'guild-1';
  const userId = 'user-1';
  const { privacy } = loadPrivacyWithStore({
    [`privacy:user:${guildId}:${userId}`]: JSON.stringify({
      recordingEnabled: true,
      transcriptionEnabled: false,
      identityVisible: null
    })
  });

  assert.equal(await privacy.shouldTranscribeUser(guildId, userId), false);
});

test('Quick Start allows transcription when the user has not opted out', async () => {
  const { privacy } = loadPrivacyWithStore();
  assert.equal(await privacy.shouldTranscribeUser('guild-2', 'user-2'), true);
});

test('transcription requires an explicit flag and an STT endpoint', () => {
  const { privacy } = loadPrivacyWithStore();
  const previousEnabled = process.env.CRAIG_TRANSCRIBE_ENABLED;
  const previousUrl = process.env.WHISPER_BASE_URL;
  try {
    delete process.env.CRAIG_TRANSCRIBE_ENABLED;
    delete process.env.WHISPER_BASE_URL;
    assert.equal(privacy.isTranscriptionConfigured(), false);
    process.env.CRAIG_TRANSCRIBE_ENABLED = '1';
    assert.equal(privacy.isTranscriptionConfigured(), false);
    process.env.WHISPER_BASE_URL = 'http://stt.example/v1';
    assert.equal(privacy.isTranscriptionConfigured(), true);
  } finally {
    if (previousEnabled === undefined) delete process.env.CRAIG_TRANSCRIBE_ENABLED;
    else process.env.CRAIG_TRANSCRIBE_ENABLED = previousEnabled;
    if (previousUrl === undefined) delete process.env.WHISPER_BASE_URL;
    else process.env.WHISPER_BASE_URL = previousUrl;
  }
});

test('legacy Archive settings inherit permanent transcript retention', async () => {
  const guildId = 'legacy-archive';
  const { privacy } = loadPrivacyWithStore({
    [`privacy:guild:${guildId}`]: JSON.stringify({ preset: 'archive', consentPolicy: 'opt-out' })
  });
  const settings = await privacy.getGuildPrivacy(guildId);
  assert.equal(settings.retainTranscripts, true);
});

test('Strict and Quick Start disable Whisper cache while Archive enables it', async () => {
  const { privacy } = loadPrivacyWithStore();
  assert.equal(privacy.PRESETS.strict.cacheTranscriptions, false);
  assert.equal(privacy.PRESETS.quick.cacheTranscriptions, false);
  assert.equal(privacy.PRESETS.archive.cacheTranscriptions, true);
});
