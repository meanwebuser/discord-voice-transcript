const test = require('node:test');
const assert = require('node:assert/strict');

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
  return require('../dist/privacy.js');
}

test('anonymous identity returns only the session alias and no Discord identifiers', async () => {
  const guildId = 'guild-identity';
  const userId = '123456789012345678';
  const privacy = loadPrivacyWithStore({
    [`privacy:guild:${guildId}`]: JSON.stringify({ identityMode: 'anonymous' }),
    [`privacy:user:${guildId}:${userId}`]: JSON.stringify({ identityVisible: false })
  });

  const identity = await privacy.resolveTranscriptIdentity(
    guildId,
    userId,
    { username: 'RealName', globalName: 'Real Name' },
    'Speaker A'
  );

  assert.deepEqual(identity, {
    displayName: 'Speaker A',
    mention: 'Speaker A',
    persistedUserId: null,
    persistedUsername: 'Speaker A'
  });
  assert.doesNotMatch(JSON.stringify(identity), /123456789012345678|RealName|Real Name|<@/);
});

test('visible identity preserves Discord-facing label', async () => {
  const privacy = loadPrivacyWithStore();
  const identity = await privacy.resolveTranscriptIdentity(
    'guild-visible',
    '42',
    { username: 'alice', globalName: 'Alice' },
    'Speaker A'
  );
  assert.equal(identity.displayName, 'Alice');
  assert.equal(identity.mention, '<@42>');
  assert.equal(identity.persistedUserId, '42');
});
