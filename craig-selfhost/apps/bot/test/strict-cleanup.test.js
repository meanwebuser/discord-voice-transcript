const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { cleanupStrictRecordingRoot } = require('../dist/strictCleanup.js');

test('startup cleanup removes all abandoned Strict artifacts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'strict-cleanup-'));
  await fs.writeFile(path.join(root, 'a.ogg'), 'audio');
  await fs.writeFile(path.join(root, 'a.ogg.data'), 'packets');
  await fs.writeFile(path.join(root, 'a.ogg.info'), '{}');

  const result = await cleanupStrictRecordingRoot({ root, removeAll: true });
  assert.equal(result.deleted, 3);
  assert.deepEqual(await fs.readdir(root), []);
  await fs.rm(root, { recursive: true, force: true });
});

test('periodic cleanup removes stale files but preserves active recent files', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'strict-cleanup-'));
  const stale = path.join(root, 'stale.ogg');
  const recent = path.join(root, 'recent.ogg');
  await fs.writeFile(stale, 'old');
  await fs.writeFile(recent, 'new');
  await fs.utimes(stale, new Date(1000), new Date(1000));
  await fs.utimes(recent, new Date(9000), new Date(9000));

  const result = await cleanupStrictRecordingRoot({ root, now: 10000, maxAgeMs: 5000 });
  assert.equal(result.deleted, 1);
  await assert.rejects(fs.access(stale));
  await fs.access(recent);
  await fs.rm(root, { recursive: true, force: true });
});
