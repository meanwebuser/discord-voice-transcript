const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { cleanupRecordingAudio } = require('../dist/audioRetention.js');

test('deletes raw Craig audio after completed transcription', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'craig-retention-'));
  const fileBase = path.join(dir, 'recording.ogg');
  await fs.writeFile(fileBase, 'ogg');
  await fs.writeFile(`${fileBase}.data`, 'packets');

  const result = await cleanupRecordingAudio({
    fileBase,
    deleteAudioAfterTranscription: true,
    transcriptionCompleted: true
  });

  assert.equal(result.deleted, true);
  await assert.rejects(fs.access(fileBase));
  await assert.rejects(fs.access(`${fileBase}.data`));
});

test('keeps audio for Archive or retryable incomplete transcription', async () => {
  for (const transcriptionCompleted of [true, false]) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'craig-retention-'));
    const fileBase = path.join(dir, 'recording.ogg');
    await fs.writeFile(fileBase, 'ogg');
    await fs.writeFile(`${fileBase}.data`, 'packets');

    const result = await cleanupRecordingAudio({
      fileBase,
      deleteAudioAfterTranscription: transcriptionCompleted ? false : true,
      transcriptionCompleted,
      deleteOnError: false
    });

    assert.equal(result.deleted, false);
    await fs.access(fileBase);
    await fs.access(`${fileBase}.data`);
  }
});


test('Strict mode deletes audio even when transcription fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'craig-retention-'));
  const fileBase = path.join(dir, 'recording.ogg');
  await fs.writeFile(fileBase, 'ogg');
  await fs.writeFile(`${fileBase}.data`, 'packets');

  const result = await cleanupRecordingAudio({
    fileBase,
    deleteAudioAfterTranscription: true,
    transcriptionCompleted: false,
    deleteOnError: true
  });

  assert.equal(result.deleted, true);
  await assert.rejects(fs.access(fileBase));
  await assert.rejects(fs.access(`${fileBase}.data`));
});
