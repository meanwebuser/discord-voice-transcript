const test = require('node:test');
const assert = require('node:assert/strict');
const { renderLiveTimeline } = require('../runtime-overrides/modules/live_timeline');

test('sorts late cross-speaker results by recording timestamp', () => {
  const text = renderLiveTimeline([
    { startMs: 11000, endMs: 12000, mention: 'А', text: 'третья' },
    { startMs: 7000, endMs: 8000, mention: 'Б', text: 'вторая' },
    { startMs: 3000, endMs: 4000, mention: 'А', text: 'первая' },
  ], 'abcdef1234');
  assert.ok(text.indexOf('А**: первая') < text.indexOf('Б**: вторая'));
  assert.ok(text.indexOf('Б**: вторая') < text.indexOf('А**: третья'));
});

test('shows waiting state and enforces Discord-safe length', () => {
  assert.match(renderLiveTimeline([], 'rec'), /Ожидаю первую реплику/);
  const text = renderLiveTimeline([{ startMs: 0, endMs: 1, mention: 'A', text: 'x'.repeat(3000) }], 'rec');
  assert.equal(text.length, 1990);
});
