const test = require('node:test');
const assert = require('node:assert/strict');

const redisPath = require.resolve('../dist/redis.js');
require.cache[redisPath] = { id: redisPath, filename: redisPath, loaded: true, exports: { client: {} } };
const { buildRecordingPrivacyNotice } = require('../dist/privacy.js');

test('Quick Start notice is visible and explains opt-out and deletion', () => {
  const notice = buildRecordingPrivacyNotice({
    preset: 'quick',
    consentPolicy: 'opt-out',
    identityMode: 'discord',
    deleteAudioAfterTranscription: true,
    transcriptRetentionHours: 24
  });
  assert.match(notice, /opt-out/i);
  assert.match(notice, /deleted after transcription/i);
  assert.match(notice, /24 hours/i);
});
