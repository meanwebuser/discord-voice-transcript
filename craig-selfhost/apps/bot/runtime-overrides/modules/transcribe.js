// Per-user Whisper transcriber for Craig recordings.
//
// Dysnomia's OGG writer uses zlib CRC32 instead of OGG CRC32 and over-allocates
// its segment table, so ffmpeg can't demux the .data file directly. This module
// re-parses the raw pages, rebuilds a spec-compliant OGG per user track, pipes
// it to ffmpeg for PCM conversion, and POSTs to the local Whisper server.
// When a transcript is ready, the module posts it back to a Discord channel
// using the same bot token (Eris REST) — no extra daemon needed.
//
// Hooked into Recording.stop() so each recording automatically produces per-user
// transcripts in `<rec_dir>/<id>.<user_id>.transcript.json`.
//
// Configuration via env vars (read at module load):
//   WHISPER_BASE_URL   e.g. http://<PRIVATE_IP>:7653/v1  (required when enabled)
//   WHISPER_API_KEY    bearer token
//   WHISPER_MODEL      default "whisper-1"
//   WHISPER_LANGUAGE   default "ru"
//   CRAIG_TRANSCRIBE_OUT_DIR  where to write transcripts
//                              (default: parent of CRAIG_REC_DIR / var/craig-transcripts)
//   CRAIG_TRANSCRIBE_CHANNEL_ID  Discord channel id to post the transcript into
//                                (falls back to the guild's first text channel)
//   CRAIG_TRANSCRIBE_WEBHOOK     optional Discord webhook URL (alternative to channel id)
//   CRAIG_TRANSCRIBE_MIN_SECONDS  skip users with < N seconds of audio (default 1.0)
//
// Enable recognition only after an STT endpoint is available:
//   CRAIG_TRANSCRIBE_ENABLED=1
//   WHISPER_BASE_URL=http://stt.example/v1

const { spawn } = require('child_process');
const { promises: fsp } = require('fs');
const http = require('http');
const https = require('https');
const { HttpsProxyAgent } = require('https-proxy-agent');
const path = require('path');
const os = require('os');
const { resolveDiscordProxy } = require('../erisProxy');
const { retentionDelayMs, deleteTranscriptArtifacts } = require('../transcriptRetention');
const { enqueueRetentionJob } = require('../persistentRetention');

const WHISPER_URL = (process.env.WHISPER_BASE_URL || '').replace(/\/$/, '');
const ENABLED = process.env.CRAIG_TRANSCRIBE_ENABLED === '1' && Boolean(WHISPER_URL);
const WHISPER_KEY = process.env.WHISPER_API_KEY || '';
const WHISPER_MODEL = process.env.WHISPER_MODEL || 'whisper-1';
const WHISPER_LANGUAGE = process.env.WHISPER_LANGUAGE || 'ru';
const WEBHOOK = process.env.CRAIG_TRANSCRIBE_WEBHOOK || null;
const CHANNEL_ID = process.env.CRAIG_TRANSCRIBE_CHANNEL_ID || null;
const MIN_SECONDS = parseFloat(process.env.CRAIG_TRANSCRIBE_MIN_SECONDS || '0.3');
const REQUEST_TIMEOUT_MS = parseInt(process.env.CRAIG_TRANSCRIBE_REQUEST_TIMEOUT_MS || '120000', 10);
const WHISPER_PROXY = process.env.WHISPER_PROXY_URL || null;
const REC_DIR = path.resolve(process.env.CRAIG_REC_DIR || path.join(__dirname, '..', '..', '..', '..', 'rec'));
const OUT_DIR = process.env.CRAIG_TRANSCRIBE_OUT_DIR
    || path.resolve(REC_DIR, '..', 'var', 'craig-transcripts');

const log = (msg) => process.stdout.write(`[transcribe] ${msg}\n`);

// Sample rate used by Craig for granule positions (chunk.time is samples at 48 kHz).
const SAMPLE_RATE = 48000;
// Two consecutive packets farther apart than this start a new "burst".
const BURST_GAP_SECONDS = 2.0;
const BURST_GAP_SAMPLES = BURST_GAP_SECONDS * SAMPLE_RATE;

// Format milliseconds as [mm:ss].
function msToTime(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(seconds / 60).toString().padStart(2, '0');
    const s = (seconds % 60).toString().padStart(2, '0');
    return `[${m}:${s}]`;
}

// Convert granule (samples at SAMPLE_RATE) to milliseconds.
function granuleToMs(g) {
    return Math.round((g / SAMPLE_RATE) * 1000);
}

// Group a user's packets (Array<{packet, granule}>) into bursts separated by
// gaps > BURST_GAP_SECONDS. Returns Array<{ startMs, endMs, packets: Buffer[] }>.
function groupIntoBursts(items) {
    const bursts = [];
    let cur = null;
    let prevGranule = null;
    for (const it of items) {
        const g = it.granule;
        if (cur === null || (prevGranule !== null && (g - prevGranule) > BURST_GAP_SAMPLES)) {
            cur = { startMs: granuleToMs(g), endMs: granuleToMs(g), packets: [] };
            bursts.push(cur);
        }
        cur.packets.push(it.packet);
        cur.endMs = granuleToMs(g + 120);  // ~2.5 ms frame at 48 kHz
        prevGranule = g;
    }
    return bursts;
}

// --- OGG CRC32 (RFC 3533, polynomial 0x04C11DB7, no final XOR) ----------------

const CRC_TABLE = new Int32Array(256);
for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
        r = (r & 0x80000000) ? (((r << 1) ^ 0x04C11DB7) >>> 0) : ((r << 1) >>> 0);
    }
    CRC_TABLE[i] = r;
}
function oggCrc32(buf) {
    let crc = 0;
    for (let i = 0; i < buf.length; i++) {
        crc = (((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xFF]) >>> 0);
    }
    return crc;
}

// --- OggBuilder: rebuild spec-compliant OGG from raw Opus packets ------------

class OggBuilder {
    constructor({ sampleRate = 48000, channels = 1, serial = 1, preSkip = 312 } = {}) {
        this.sampleRate = sampleRate;
        this.channels = channels;
        this.serial = serial;
        this.preSkip = preSkip;
        this.nextSeq = 0;
        this.samplesWritten = 0;
        this.out = Buffer.alloc(0);
        this._writeHeaderPages();
    }
    _makePage(granule, packet, flags) {
        const plen = packet ? packet.length : 0;
        let nseg, segTable;
        if (plen === 0) {
            nseg = 0;
            segTable = Buffer.alloc(0);
        } else {
            nseg = Math.ceil(plen / 255);
            const parts = [];
            let r = plen;
            while (r >= 255) { parts.push(255); r -= 255; }
            if (r > 0) parts.push(r);
            segTable = Buffer.from(parts);
        }
        const header = Buffer.alloc(27 + nseg + plen);
        header.write('OggS', 0);
        header.writeUInt8(0, 4);
        header.writeUInt8(flags, 5);
        header.writeBigUInt64LE(BigInt(granule), 6);
        header.writeUInt32LE(this.serial >>> 0, 14);
        header.writeUInt32LE(this.nextSeq >>> 0, 18);
        // CRC placeholder at 22
        header.writeUInt8(nseg, 26);
        if (nseg > 0) segTable.copy(header, 27);
        if (plen > 0) packet.copy(header, 27 + nseg);
        header.writeUInt32LE(oggCrc32(header), 22);
        return header;
    }
    _writeHeaderPages() {
        const head = Buffer.alloc(19);
        head.write('OpusHead', 0);
        head.writeUInt8(1, 8);                         // version
        head.writeUInt8(this.channels, 9);             // channel count
        head.writeUInt16LE(this.preSkip, 10);          // pre-skip (312 samples)
        head.writeUInt32LE(this.sampleRate >>> 0, 12); // sample rate
        head.writeInt16LE(0, 16);                      // output gain
        head.writeUInt8(0, 18);                        // mapping family
        const tags = Buffer.alloc(8 + 4 + 8 + 4);     // "OpusTags" + len + vendor + comment_count
        tags.write('OpusTags', 0);
        tags.writeUInt32LE(8, 8);                      // vendor string length
        tags.write('craig-tr', 12);                    // vendor string
        tags.writeUInt32LE(0, 20);                     // comment list length
        this.out = Buffer.concat([this.out, this._makePage(0, head, 0x02)]);
        this.nextSeq += 1;
        this.out = Buffer.concat([this.out, this._makePage(0, tags, 0)]);
        this.nextSeq += 1;
    }
    addPackets(packets, frameSamples = 120) {
        for (const pkt of packets) {
            const buf = Buffer.isBuffer(pkt) ? pkt : pkt.packet;
            this.samplesWritten += frameSamples;
            this.out = Buffer.concat([this.out, this._makePage(this.samplesWritten, buf, 0)]);
            this.nextSeq += 1;
        }
    }
    finalize() {
        if (this.out.length === 0) return;
        const idx = this.out.lastIndexOf('OggS');
        if (idx < 0) return;
        const page = Buffer.from(this.out.slice(idx));
        page[5] = page[5] | 0x04;
        page.writeUInt32LE(0, 22);
        page.writeUInt32LE(oggCrc32(page), 22);
        this.out = Buffer.concat([this.out.slice(0, idx), page]);
    }
    toBuffer() { return this.out; }
}

// --- Parse Dysnomia .data into per-user Opus packets -------------------------

// Reads 6-byte little-endian granule position from an OGG page header at offset i.
// Returns -1 if the granule is invalid (e.g. -1 sentinel used by some encoders).
function readGranule48(data, i) {
    // OggEncoder writes via `header.writeUIntLE(granulePos, 6, 6)` — 6 bytes.
    // Read all 6 bytes manually to avoid BigInt where possible.
    const lo = data.readUInt32LE(i + 6);
    const hi = data.readUInt16LE(i + 6 + 4);
    // Reconstruct as a JS number (safe up to 2^53, ~104 days of 48 kHz audio).
    return lo + hi * 0x100000000;
}

// Returns Map<streamNo, Array<{ packet: Buffer, granule: number }>>.
// granule is samples at 48 kHz since recording start (Craig's chunk.time).
// For legacy callers expecting Buffer[], set `opts.returnFlat=true` to get
// Map<streamNo, Buffer[]> (granules discarded).
function parseOggPacketsByStream(data, opts = {}) {
    const returnFlat = opts.returnFlat === true;
    const byStream = new Map();
    const ensure = (streamNo) => {
        let arr = byStream.get(streamNo);
        if (!arr) { arr = []; byStream.set(streamNo, arr); }
        return arr;
    };
    let i = 0;
    while (i + 27 <= data.length) {
        if (data[i] !== 0x4F || data[i + 1] !== 0x67 || data[i + 2] !== 0x67 || data[i + 3] !== 0x53) break;
        if (data[i + 4] !== 0) break;
        const flags = data[i + 5];
        const granule = readGranule48(data, i);
        const streamNo = data.readUInt32LE(i + 14);
        const nseg = data[i + 26];
        const segTable = data.slice(i + 27, i + 27 + nseg);
        let segTotal = 0;
        for (let k = 0; k < nseg; k++) segTotal += segTable[k];
        const dataStart = i + 27 + nseg;
        if (dataStart + segTotal > data.length) break;
        let cursor = dataStart;
        if (flags & 0x04) break;  // EOS — don't parse further
        // Skip the two-page pattern: audio packet followed by empty timestamp page.
        // Empty pages have nseg=0, so the only packets are inside non-empty pages.
        for (let k = 0; k < nseg; k++) {
            const segLen = segTable[k];
            if (segLen > 0) {
                const pkt = data.slice(cursor, cursor + segLen);
                // Skip Dysnomia's 3-byte comfort-noise frame (TOC=0xf8).
                if (!(pkt.length === 3 && pkt[0] === 0xF8)) {
                    const arr = ensure(streamNo);
                    if (returnFlat) {
                        arr.push(pkt);
                    } else {
                        arr.push({ packet: pkt, granule });
                    }
                }
            }
            cursor += segLen;
        }
        i = dataStart + segTotal;
    }
    return byStream;
}

// --- ffmpeg: OGG → 16 kHz mono PCM/WAV --------------------------------------

function oggToWav(oggBuffer, wavPath) {
    return new Promise((resolve, reject) => {
        const ff = spawn('ffmpeg', [
            '-y', '-loglevel', 'error',
            '-f', 'ogg', '-i', 'pipe:0',
            '-ar', '16000', '-ac', '1', '-f', 'wav', wavPath,
        ], { stdio: ['pipe', 'ignore', 'pipe'] });
        let stderr = '';
        ff.stderr.on('data', (b) => { stderr += b.toString(); });
        ff.on('error', reject);
        ff.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-500)}`));
        });
        ff.stdin.on('error', () => {});  // ffmpeg may close stdin early
        ff.stdin.end(oggBuffer);
    });
}

// --- HTTP POST to Whisper /v1/audio/transcriptions ---------------------------

// `opts.responseFormat` defaults to 'verbose_json' so callers always get
// the `segments` array with start/end timestamps. Pass 'json' for the
// minimal {"text": "..."} response.
async function transcribeWav(wavPath, opts = {}) {
    if (!WHISPER_URL) throw new Error('WHISPER_BASE_URL is not configured');
    // Lazy import node:fs to read the file and pass as multipart.
    const { readFileSync } = require('fs');
    const responseFormat = opts.responseFormat || 'verbose_json';
    const boundary = '----craigtranscribe' + Date.now().toString(36);
    const fileBuf = readFileSync(wavPath);
    const head = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="audio.wav"\r\n` +
        `Content-Type: audio/wav\r\n\r\n`
    );
    const mid = Buffer.from(
        `\r\n--${boundary}\r\n` +
        `Content-Disposition: form-data; name="model"\r\n\r\n${WHISPER_MODEL}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="language"\r\n\r\n${WHISPER_LANGUAGE}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="response_format"\r\n\r\n${responseFormat}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="cache"\r\n\r\n${opts.cache === false ? 'false' : 'true'}\r\n` +
        `--${boundary}--\r\n`
    );
    const body = Buffer.concat([head, fileBuf, mid]);

    const headers = { 'Content-Type': `multipart/form-data; boundary=${boundary}` };
    if (WHISPER_KEY) headers['Authorization'] = `Bearer ${WHISPER_KEY}`;

    const url = new URL(`${WHISPER_URL}/audio/transcriptions`);
    const transport = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = transport.request({
            method: 'POST',
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            agent: WHISPER_PROXY ? new HttpsProxyAgent(WHISPER_PROXY) : undefined,
            timeout: REQUEST_TIMEOUT_MS,
            headers: { ...headers, 'Content-Length': body.length },
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                if (res.statusCode !== 200) {
                    return reject(new Error(`Whisper ${res.statusCode}: ${text.slice(0, 500)}`));
                }
                try { resolve(JSON.parse(text)); } catch (e) { reject(e); }
            });
        });
        req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`Whisper request timed out after ${REQUEST_TIMEOUT_MS}ms`)));
        req.on('error', reject);
        req.write(body);
        req.end();
    });
}

async function postWebhook(content) {
    if (!WEBHOOK) return;
    const body = JSON.stringify({ content: content.slice(0, 1900) });
    const url = new URL(WEBHOOK);
    const transport = url.protocol === 'https:' ? https : http;
    const proxyUrl = resolveDiscordProxy();
    return new Promise((resolve) => {
        const req = transport.request({
            method: 'POST',
            hostname: url.hostname,
            port: url.port || (url.protocol === 'https:' ? 443 : 80),
            path: url.pathname + url.search,
            agent: proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined,
            timeout: REQUEST_TIMEOUT_MS,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        }, (res) => { res.on('data', () => {}); res.on('end', resolve); });
        req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy());
        req.on('error', () => resolve());
        req.write(body);
        req.end();
    });
}

// --- Discord post (using the same bot token via Eris REST) ------------------

async function postDiscord(bot, channelId, content) {
    if (!bot || !channelId) return null;
    try {
        const msg = await bot.createMessage(channelId, { content: content.slice(0, 1990) });
        return msg;
    } catch (e) {
        log(`discord post failed (channel=${channelId}): ${e.message}`);
        return null;
    }
}

async function editDiscord(bot, channelId, messageId, content) {
    if (!bot || !channelId || !messageId) return false;
    try {
        await bot.editMessage(channelId, messageId, { content: content.slice(0, 1990) });
        return true;
    } catch (e) {
        log(`discord edit failed (channel=${channelId}, msg=${messageId}): ${e.message}`);
        return false;
    }
}

function resolveChannelId(bot, recording) {
    if (CHANNEL_ID) return CHANNEL_ID;
    // Fall back to the guild's first text channel.
    try {
        const guild = bot?.guilds?.get?.(recording.channel?.guild?.id);
        if (!guild) return null;
        for (const ch of guild.channels.values()) {
            if (ch.type === 0) return ch.id;  // 0 = GUILD_TEXT
        }
    } catch (e) { /* ignore */ }
    return null;
}

// --- Public entry: transcribeRecording(recording) ----------------------------

async function transcribeRecording(recording) {
    if (!ENABLED) return;
    const recId = recording.id;
    // fileBase is a local in start(); the .data path lives next to .header1/.header2
    // in recorder.recordingPath (defaults to <repo>/craig-selfhost/rec).
    const recDir = recording.recorder?.recordingPath
        || process.env.CRAIG_REC_DIR
        || REC_DIR;
    const fileBase = recording.fileBase || path.join(recDir, `${recId}.ogg`);
    const dataPath = `${fileBase}.data`;
    const bot = recording.recorder?.client?.bot;
    const channelId = resolveChannelId(bot, recording);

    let data;
    try {
        data = await fsp.readFile(dataPath);
    } catch (e) {
        log(`skip ${recId}: cannot read ${dataPath} (${e.message})`);
        if (channelId) {
            await postDiscord(bot, channelId, `🎙️ \`${recId.slice(0, 8)}\`: ⚠️ нет аудио (${e.code === 'ENOENT' ? 'файл не создан — запись не стартовала (TUN/voice WS)' : e.message})`);
        }
        return;
    }
    const byStream = parseOggPacketsByStream(data);
    if (byStream.size === 0) {
        log(`skip ${recId}: no audio packets`);
        if (channelId) {
            await postDiscord(bot, channelId, `🎙️ \`${recId.slice(0, 8)}\`: пусто (нет Opus-пакетов в .data)`);
        }
        return;
    }
    await fsp.mkdir(OUT_DIR, { recursive: true });

    // Build streamNo → user map from the .users map.
    const streamToUser = new Map();
    for (const [userId, u] of Object.entries(recording.users || {})) {
        streamToUser.set(u.track, { userId, username: u.username, globalName: u.globalName });
    }

    const summary = { recording_id: recId, wall_ts: Date.now() / 1000, tracks: [] };
    // Chronologically interleaved entries across ALL users.
    // Each entry: { startMs, endMs, mention, userLabel, userId, text, error? }
    const { renderLiveTimeline } = require('./live_timeline');
    const { shouldTranscribeUser, resolveTranscriptIdentity, getGuildPrivacy } = require('../privacy');
    const guildIdForPrivacy = recording.channel?.guild?.id || recording.guildId || recording.recorder?.guildId;
    const guildPrivacy = guildIdForPrivacy ? await getGuildPrivacy(guildIdForPrivacy) : null;
    const entries = [];
    const transcriptArtifacts = [];
    const discordMessageIds = [];
    const speakerAliases = new Map();
    const aliasFor = (userId) => {
        if (!speakerAliases.has(userId)) {
            const n = speakerAliases.size;
            const letter = String.fromCharCode(65 + (n % 26));
            const suffix = n >= 26 ? String(Math.floor(n / 26) + 1) : '';
            speakerAliases.set(userId, `Speaker ${letter}${suffix}`);
        }
        return speakerAliases.get(userId);
    };

    let lastLiveBody = '';
    const refreshLiveMessage = async () => {
        if (!channelId || !statusMsg) return;
        const body = renderLiveTimeline(entries, recId);
        if (body === lastLiveBody) return;
        if (await editDiscord(bot, channelId, statusMsg.id, body)) lastLiveBody = body;
    };

    // Post a "processing..." status, then EDIT it in place when done so the
    // user sees a single message that turns from "Расшифровываю" into
    // "Расшифровал + result". Falls back to a fresh post if editing fails.
    let statusMsg = null;
    if (channelId) {
        statusMsg = await postDiscord(
            bot, channelId,
            `🎙️ Расшифровываю \`${recId.slice(0, 8)}\`… (${byStream.size} спикер(ов))`
        );
    }

    for (const [streamNo, items] of byStream.entries()) {
        const owner = streamToUser.get(streamNo);
        const rawUserId = owner ? owner.userId : `unknown-${streamNo}`;
        const guildId = recording.channel?.guild?.id || recording.guildId || recording.recorder?.guildId;
        if (owner?.userId && guildId && !(await shouldTranscribeUser(guildId, owner.userId))) {
            log(`skip ${recId}/stream#${streamNo}: transcription disabled by privacy settings`);
            summary.tracks.push({ streamNo, skipped: 'transcription_disabled' });
            continue;
        }
        const identity = owner?.userId && guildId
            ? await resolveTranscriptIdentity(guildId, owner.userId, owner, aliasFor(owner.userId))
            : {
                displayName: `stream#${streamNo}`,
                mention: `stream#${streamNo}`,
                persistedUserId: null,
                persistedUsername: `stream#${streamNo}`,
            };
        const userLabel = identity.displayName;
        const userId = identity.persistedUserId;
        const mention = identity.mention;

        // Each user's packets are grouped into bursts separated by > BURST_GAP_SECONDS.
        // Each burst gets transcribed independently so its segment timestamps
        // can be shifted by the burst's absolute start (from granule positions).
        const bursts = groupIntoBursts(items);
        // Total speech seconds (sum across bursts) for the skip threshold + log.
        const totalSamples = items.length * 120;
        const seconds = totalSamples / SAMPLE_RATE;
        if (seconds < MIN_SECONDS) {
            log(`skip ${recId}/${userLabel}: ${seconds.toFixed(1)}s < ${MIN_SECONDS}s threshold`);
            summary.tracks.push({ userId, username: identity.persistedUsername, seconds: +seconds.toFixed(2), skipped: 'too_short' });
            continue;
        }

        const userSegments = [];  // for per-user JSON transcript
        let userFullText = [];
        let userError = null;

        for (let bIdx = 0; bIdx < bursts.length; bIdx++) {
            const burst = bursts[bIdx];
            const burstSeconds = (burst.packets.length * 2.5) / 1000;
            // Drop micro-bursts (< MIN_SECONDS): they're usually click/noise.
            if (burstSeconds < MIN_SECONDS) continue;

            const builder = new OggBuilder();
            builder.addPackets(burst.packets);
            builder.finalize();
            const oggBuf = builder.toBuffer();

            const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'craigtr-'));
            const wavPath = path.join(tmpDir, `${recId}-${streamNo}-b${bIdx}.wav`);
            try {
                await oggToWav(oggBuf, wavPath);
                const payload = await transcribeWav(wavPath, { cache: guildPrivacy?.cacheTranscriptions !== false });
                const segs = Array.isArray(payload.segments) && payload.segments.length
                    ? payload.segments
                    : (payload.text ? [{ start: 0, end: burstSeconds, text: payload.text }] : []);
                for (const seg of segs) {
                    const segText = (seg.text || '').trim();
                    if (!segText) continue;
                    // seg.start/end are seconds RELATIVE to this burst's WAV.
                    // Shift by the burst's absolute start to get recording-relative time.
                    const absStartMs = burst.startMs + Math.max(0, seg.start) * 1000;
                    const absEndMs = burst.startMs + Math.max(0, seg.end || seg.start) * 1000;
                    entries.push({
                        startMs: absStartMs,
                        endMs: absEndMs,
                        mention,
                        userLabel,
                        userId,
                        text: segText,
                    });
                    userSegments.push({
                        start: +(seg.start || 0).toFixed(2),
                        end: +(seg.end || seg.start || 0).toFixed(2),
                        abs_start_ms: absStartMs,
                        text: segText,
                    });
                    userFullText.push(segText);
                    // Show this role-attributed segment immediately. The full
                    // timeline is re-sorted on every update, so late results from
                    // another speaker are inserted at their correct timestamp.
                    await refreshLiveMessage();
                }
            } catch (e) {
                log(`error ${recId}/${userLabel} burst#${bIdx}: ${e.message}`);
                userError = e.message;
                entries.push({
                    startMs: burst.startMs,
                    endMs: burst.endMs,
                    mention,
                    userLabel,
                    userId,
                    error: e.message,
                });
            } finally {
                await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
            }
        }

        const transcriptText = userFullText.join(' ').trim();
        // Best-effort per-user transcript JSON (now with segment-level timestamps).
        if (transcriptText || userError) {
            const transcriptKey = userId || `speaker-${streamNo}`;
            const transcriptPath = path.join(OUT_DIR, `${recId}.${streamNo}.${transcriptKey}.json`);
            const out = {
                recording_id: recId,
                user_id: userId,
                username: identity.persistedUsername,
                stream_no: streamNo,
                wall_ts: Date.now() / 1000,
                audio_seconds: +seconds.toFixed(3),
                text: transcriptText || null,
                segments: userSegments,
                error: userError,
            };
            await fsp.writeFile(transcriptPath, JSON.stringify(out, null, 2)).then(() => transcriptArtifacts.push(transcriptPath)).catch((e) =>
                log(`writeFile ${transcriptPath} failed: ${e.message}`));
        }

        summary.tracks.push({
            userId, username: identity.persistedUsername, seconds: +seconds.toFixed(2),
            text: transcriptText || null, error: userError,
            bursts: bursts.length, segments: userSegments.length,
        });
        if (transcriptText) {
            await postWebhook(`🎙️ \`${recId.slice(0, 8)}\` **${userLabel}**: ${transcriptText}`);
        }
    }

    // Sort all entries (across all users) chronologically by absolute start.
    entries.sort((a, b) => a.startMs - b.startMs);

    // Render each entry as `[mm:ss] **@user**: text`. Errors get a ⚠️ prefix.
    const lines = entries.map((e) => {
        const ts = msToTime(e.startMs);
        if (e.error) return `${ts} **${e.mention}**: ⚠️ ${e.error}`;
        return `${ts} **${e.mention}**: ${e.text}`;
    });

    // Edit the status message with the final result. If the result is too
    // long, post the rest as follow-up messages; if editing itself failed,
    // post the result as a fresh message.
    if (channelId && statusMsg) {
        let result;
        if (lines.length > 0) {
            const header = `🎙️ Расшифровал \`${recId}\``;
            const body = lines.join('\n');
            result = `${header}\n${'─'.repeat(20)}\n${body}`;
        } else {
            result = `🎙️ Расшифровал \`${recId}\`: ничего не сказал никто 🤷`;
        }
        // First chunk: edit the status message in place.
        const first = result.slice(0, 1990);
        const edited = await editDiscord(bot, channelId, statusMsg.id, first);
        if (edited) discordMessageIds.push(statusMsg.id);
        if (!edited) {
            const posted = await postDiscord(bot, channelId, first);
            if (posted?.id) discordMessageIds.push(posted.id);
        }
        // Remaining chunks (Discord 2000-char limit): fresh follow-ups.
        for (let i = 1900; i < result.length; i += 1900) {
            const posted = await postDiscord(bot, channelId, result.slice(i, i + 1900));
            if (posted?.id) discordMessageIds.push(posted.id);
        }
    } else if (channelId) {
        // No status message was posted (bot was null or env misconfigured).
        // Post a fresh final message.
        if (lines.length > 0) {
            const body = lines.join('\n');
            for (let i = 0; i < body.length; i += 1900) {
                const posted = await postDiscord(bot, channelId, body.slice(i, i + 1900));
                if (posted?.id) discordMessageIds.push(posted.id);
            }
        } else {
            const posted = await postDiscord(bot, channelId, `🎙️ \`${recId.slice(0, 8)}\`: ничего не сказал никто 🤷`);
            if (posted?.id) discordMessageIds.push(posted.id);
        }
    }

    // One-line summary JSONL entry per recording (handy for `tail -f`).
    // Best-effort: never blocks the Discord post.
    summary.entries = entries.length;
    summary.first_at_ms = entries.length ? entries[0].startMs : null;
    summary.last_at_ms = entries.length ? entries[entries.length - 1].startMs : null;
    const summaryPath = path.join(OUT_DIR, `${recId}.jsonl`);
    await fsp.appendFile(summaryPath, JSON.stringify(summary) + '\n').then(() => transcriptArtifacts.push(summaryPath)).catch((e) =>
        log(`appendFile ${summaryPath} failed: ${e.message}`));

    try {
        const guildId = recording.channel?.guild?.id || recording.guildId || recording.recorder?.guildId;
        if (guildId) {
            const privacy = await getGuildPrivacy(guildId);
            if (!privacy.retainTranscripts) {
                const delayMs = retentionDelayMs(privacy.transcriptRetentionHours);
                await enqueueRetentionJob({
                    id: `${recId}:${Date.now()}`,
                    dueAt: Date.now() + delayMs,
                    files: [...new Set(transcriptArtifacts)],
                    channelId,
                    messageIds: [...new Set(discordMessageIds)],
                });
            }
        }
    } catch (e) {
        log(`retention enqueue failed: ${e.message}`);
    }
    log(`done ${recId} (${summary.tracks.length} tracks, ${entries.length} segments, posted=${lines.length > 0})`);
}

const _log = (msg) => process.stdout.write(`[transcribe] ${msg}\n`);

module.exports = {
    OggBuilder,
    oggCrc32,
    parseOggPacketsByStream,
    transcribeRecording,
    postDiscord,
    editDiscord,
    oggToWav,
    transcribeWav,
    msToTime,
    groupIntoBursts,
    log: _log,
};
