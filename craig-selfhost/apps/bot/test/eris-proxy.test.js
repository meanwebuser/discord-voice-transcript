const test = require('node:test');
const assert = require('node:assert/strict');
const { applyErisProxy, resolveDiscordProxy } = require('../dist/erisProxy.js');

test('explicit direct mode disables ambient proxy variables', () => {
  assert.equal(resolveDiscordProxy({
    DISCORD_NETWORK_MODE: 'direct',
    DISCORD_PROXY_URL: 'http://proxy.example:3128',
    HTTPS_PROXY: 'http://ambient.example:3128',
  }), null);
});

test('proxy mode prefers the explicit Discord proxy', () => {
  assert.equal(resolveDiscordProxy({
    DISCORD_NETWORK_MODE: 'proxy',
    DISCORD_PROXY_URL: 'http://proxy.example:3128',
    HTTPS_PROXY: 'http://ambient.example:3128',
  }), 'http://proxy.example:3128');
});

test('applies one proxy agent to REST, gateway and voice websocket options', () => {
  class FakeAgent { constructor(url) { this.url = url; } }
  const options = { ws: { socketOptions: { keepAlive: true } }, voice: { ws: {} } };
  const result = applyErisProxy(options, 'http://<PRIVATE_IP>:3128', FakeAgent);
  assert.equal(result.rest.agent.url, 'http://<PRIVATE_IP>:3128');
  assert.equal(result.ws.agent, result.rest.agent);
  assert.equal(result.voice.ws.agent, result.rest.agent);
  assert.equal(result.ws.socketOptions.keepAlive, true);
});
