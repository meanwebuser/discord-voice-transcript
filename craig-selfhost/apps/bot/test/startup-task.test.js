const test = require('node:test');
const assert = require('node:assert/strict');

const { runStartupTaskWithTimeout } = require('../dist/startupTask.js');

test('startup task timeout does not block module loading', async () => {
  let logged = '';
  const result = await runStartupTaskWithTimeout({
    name: 'emoji sync',
    timeoutMs: 5,
    task: () => new Promise(() => {}),
    onError: (message) => { logged = message; }
  });
  assert.equal(result.completed, false);
  assert.match(logged, /emoji sync timed out/i);
});

test('successful startup task completes normally', async () => {
  const result = await runStartupTaskWithTimeout({
    name: 'emoji sync',
    timeoutMs: 50,
    task: async () => 42,
    onError: () => {}
  });
  assert.deepEqual(result, { completed: true, value: 42 });
});
