const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { retentionDelayMs, deleteTranscriptArtifacts, scheduleDiscordDeletion } = require('../dist/transcriptRetention.js');

test('maps preset retention hours to deterministic milliseconds', () => {
  assert.equal(retentionDelayMs(24), 24 * 60 * 60 * 1000);
  assert.equal(retentionDelayMs(1), 60 * 60 * 1000);
  assert.equal(retentionDelayMs(0), 0);
});

test('deletes transcript artifacts idempotently', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-retention-'));
  const files = [path.join(dir, 'a.json'), path.join(dir, 'b.jsonl')];
  await Promise.all(files.map((f) => fs.writeFile(f, 'private transcript')));
  await deleteTranscriptArtifacts(files);
  await deleteTranscriptArtifacts(files);
  for (const file of files) await assert.rejects(fs.access(file));
});

test('schedules Discord deletion with injected clock and deleter', async () => {
  const calls = [];
  const timers = [];
  scheduleDiscordDeletion({
    channelId: 'c1',
    messageIds: ['m1', 'm2'],
    delayMs: 3600,
    deleteMessage: async (channelId, messageId) => calls.push([channelId, messageId]),
    setTimer: (fn, delay) => { timers.push(delay); fn(); return 1; }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(timers, [3600]);
  assert.deepEqual(calls, [['c1', 'm1'], ['c1', 'm2']]);
});
