const test = require('node:test');
const assert = require('node:assert/strict');

function loadModule() {
  const jobs = new Map();
  const redisPath = require.resolve('../dist/redis.js');
  const modulePath = require.resolve('../dist/persistentRetention.js');
  delete require.cache[modulePath];
  require.cache[redisPath] = {
    id: redisPath,
    filename: redisPath,
    loaded: true,
    exports: {
      client: {
        async zadd(_key, score, member) { jobs.set(member, Number(score)); return 1; },
        async zrangebyscore(_key, min, max) {
          const lower = min === '-inf' ? -Infinity : Number(min);
          const upper = max === '+inf' ? Infinity : Number(max);
          return [...jobs.entries()].filter(([, score]) => score >= lower && score <= upper).map(([member]) => member);
        },
        async zrem(_key, member) { return jobs.delete(member) ? 1 : 0; }
      }
    }
  };
  return { retention: require('../dist/persistentRetention.js'), jobs };
}

test('enqueue persists an absolute due time that survives process restart', async () => {
  const { retention, jobs } = loadModule();
  await retention.enqueueRetentionJob({ id: 'job-1', dueAt: 5000, files: ['/tmp/a'], channelId: 'c', messageIds: ['m'] });
  assert.equal([...jobs.values()][0], 5000);
});

test('worker executes only expired jobs and removes them after success', async () => {
  const { retention, jobs } = loadModule();
  await retention.enqueueRetentionJob({ id: 'old', dueAt: 1000, files: ['/tmp/old'], channelId: 'c', messageIds: ['m1'] });
  await retention.enqueueRetentionJob({ id: 'future', dueAt: 9000, files: ['/tmp/future'], channelId: 'c', messageIds: ['m2'] });
  const deletedFiles = [];
  const deletedMessages = [];
  const result = await retention.processDueRetentionJobs({
    now: 5000,
    deleteFiles: async (files) => deletedFiles.push(...files),
    deleteMessage: async (channelId, messageId) => deletedMessages.push([channelId, messageId])
  });
  assert.deepEqual(result, { processed: 1, failed: 0 });
  assert.deepEqual(deletedFiles, ['/tmp/old']);
  assert.deepEqual(deletedMessages, [['c', 'm1']]);
  assert.equal(jobs.size, 1);
});

test('failed jobs remain queued for retry', async () => {
  const { retention, jobs } = loadModule();
  await retention.enqueueRetentionJob({ id: 'retry', dueAt: 1000, files: ['/tmp/a'], channelId: 'c', messageIds: [] });
  const result = await retention.processDueRetentionJobs({ now: 2000, deleteFiles: async () => { throw new Error('disk busy'); }, deleteMessage: async () => {} });
  assert.deepEqual(result, { processed: 0, failed: 1 });
  assert.equal(jobs.size, 1);
});
