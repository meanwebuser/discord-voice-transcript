const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeProxyUrl, configureGlobalProxy } = require('../dist/networkProxy.js');

test('normalizes a configured Discord proxy URL', () => {
  assert.equal(normalizeProxyUrl(' http://<PRIVATE_IP>:18080 '), 'http://<PRIVATE_IP>:18080/');
  assert.equal(normalizeProxyUrl(''), null);
});

test('rejects unsupported proxy schemes', () => {
  assert.throws(() => normalizeProxyUrl('file:///tmp/socket'), /Unsupported proxy protocol/);
});

test('configures the global dispatcher exactly once', () => {
  const calls = [];
  class FakeProxyAgent { constructor(url) { this.url = url; } }
  const first = configureGlobalProxy({
    proxyUrl: 'http://<PRIVATE_IP>:18080',
    ProxyAgent: FakeProxyAgent,
    setGlobalDispatcher: (agent) => calls.push(agent)
  });
  const second = configureGlobalProxy({
    proxyUrl: 'http://<PRIVATE_IP>:18080',
    ProxyAgent: FakeProxyAgent,
    setGlobalDispatcher: (agent) => calls.push(agent)
  });
  assert.equal(first.configured, true);
  assert.equal(second.configured, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://<PRIVATE_IP>:18080/');
});
