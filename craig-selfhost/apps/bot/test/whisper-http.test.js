const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

test('transcription client uses the configured HTTP endpoint without a fake bearer token', async () => {
  const requests = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: Buffer.concat(chunks).toString(),
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: 'hello', segments: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '<PRIVATE_IP>', resolve));

  const previous = {
    baseUrl: process.env.WHISPER_BASE_URL,
    apiKey: process.env.WHISPER_API_KEY,
    proxy: process.env.WHISPER_PROXY_URL,
  };
  process.env.WHISPER_BASE_URL = `http://<PRIVATE_IP>:${server.address().port}/v1`;
  delete process.env.WHISPER_API_KEY;
  delete process.env.WHISPER_PROXY_URL;

  const redisPath = require.resolve('../dist/redis.js');
  require.cache[redisPath] = {
    id: redisPath,
    filename: redisPath,
    loaded: true,
    exports: { client: {} },
  };
  const modulePath = require.resolve('../dist/modules/transcribe.js');
  delete require.cache[modulePath];
  const { transcribeWav } = require('../dist/modules/transcribe.js');
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'craig-whisper-http-'));
  const wavPath = path.join(tempDir, 'sample.wav');
  await fs.writeFile(wavPath, 'wav payload');

  try {
    const result = await transcribeWav(wavPath, { responseFormat: 'json' });
    assert.equal(result.text, 'hello');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].authorization, undefined);
    assert.match(requests[0].contentType, /multipart\/form-data; boundary=/);
    assert.match(requests[0].body, /name="file"/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
    if (previous.baseUrl === undefined) delete process.env.WHISPER_BASE_URL;
    else process.env.WHISPER_BASE_URL = previous.baseUrl;
    if (previous.apiKey === undefined) delete process.env.WHISPER_API_KEY;
    else process.env.WHISPER_API_KEY = previous.apiKey;
    if (previous.proxy === undefined) delete process.env.WHISPER_PROXY_URL;
    else process.env.WHISPER_PROXY_URL = previous.proxy;
  }
});
