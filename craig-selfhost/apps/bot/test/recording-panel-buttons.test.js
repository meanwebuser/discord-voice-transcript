const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeButtonVisual } = require('../dist/recordingPanel.js');

test('button always has a visible label when emoji is unavailable', () => {
  assert.deepEqual(normalizeButtonVisual({ label: '', emoji: null, fallbackLabel: 'Encryption info' }), {
    label: 'Encryption info'
  });
});

test('button can keep both label and emoji when emoji is available', () => {
  const emoji = { id: '1', name: 'lock' };
  assert.deepEqual(normalizeButtonVisual({ label: 'Encryption info', emoji, fallbackLabel: 'Encryption info' }), {
    label: 'Encryption info',
    emoji
  });
});
