const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { selectRecordingFileBase, sanitizeRecordingInfo } = require('../dist/recordingPrivacyStorage.js');

test('Strict mode stores recordings under tmpfs and not the persistent Craig folder', () => {
  const file = selectRecordingFileBase({
    preset: 'strict',
    recordingId: 'rec-123',
    persistentRoot: '/srv/craig/rec',
    strictRoot: '/dev/shm/craig-strict'
  });
  assert.equal(file, path.join('/dev/shm/craig-strict', 'rec-123.ogg'));
  assert.doesNotMatch(file, /srv\/craig\/rec/);
});

test('non-Strict modes retain the normal Craig recording path', () => {
  assert.equal(selectRecordingFileBase({
    preset: 'quick',
    recordingId: 'rec-123',
    persistentRoot: '/srv/craig/rec',
    strictRoot: '/dev/shm/craig-strict'
  }), '/srv/craig/rec/rec-123.ogg');
});

test('Strict metadata removes Discord identities and access secrets', () => {
  const clean = sanitizeRecordingInfo({
    preset: 'strict',
    metadata: {
      key: 'access-secret',
      delete: 'delete-secret',
      guild: 'Private Guild',
      guildExtra: { id: '111', name: 'Private Guild' },
      channel: 'meeting',
      channelExtra: { id: '222', name: 'meeting' },
      requester: 'alice',
      requesterExtra: { username: 'alice', globalName: 'Alice' },
      requesterId: '333',
      clientId: '444',
      format: 1
    }
  });
  assert.deepEqual(clean, { format: 1, privacyMode: 'strict' });
  assert.doesNotMatch(JSON.stringify(clean), /111|222|333|444|alice|secret|Private Guild|meeting/);
});
