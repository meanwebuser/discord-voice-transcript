// Real-time Whisper transcriber for Craig recordings.
//
// Tails the .data file the recorder is writing, groups new Opus packets
// by stream_no (one stream per Discord user), and fires a partial Whisper
// transcription every `minIntervalMs`. Each user's transcript is its
// own Discord message that we EDIT in place.
//
// The user-message body is rendered as:
//
//   **<mention>**:
//   > first chunk after the previous pause
//   > second chunk
//   > third chunk
//
// Chunks are separated by ~3 s of silence (configurable). Within a
// single "talking burst" we detect the longest common prefix between
// the previous Whisper result and the new one, and only append the
// suffix — so a 30 s monologue produces ONE line that grows, not ten
// duplicated lines. A hard char cap (default 500) per chunk also
// forces a new chunk when the user keeps talking past that limit.
//
// On stop, finalFlush() re-transcribes any un-emitted tail, edits the
// live message one last time, and the recorder purges the on-disk
// .data / .ogg / .header* / .info / .users / .log files so the bot
// keeps only the JSON transcript, not the voice.

const { promises: fsp } = require('fs');
const path = require('path');
const {
    parseOggPacketsByStream,
    OggBuilder,
    oggToWav,
    transcribeWav,
    postDiscord,
    editDiscord,
    msToTime,
    log,
} = require('./transcribe');
const { resolveTranscriptIdentity } = require('../privacy');

// Longest common prefix (case-insensitive) that ends on a word boundary.
function commonPrefix(a, b) {
    const lim = Math.min(a.length, b.length);
    let i = 0;
    while (i < lim) {
        const ca = a.charCodeAt(i);
        const cb = b.charCodeAt(i);
        const eq = (ca | 32) === (cb | 32) || ca === cb;
        if (!eq) break;
        i++;
    }
    // Snap to previous space/punct boundary so we don't split a word.
    for (let j = i; j > 0; j--) {
        const c = a.charCodeAt(j - 1);
        if (c === 0x20 || c === 0x2c || c === 0x2e || c === 0x21 || c === 0x3f) return j;
    }
    return i;
}

// msToTime is imported from ./transcribe

class RealtimeTranscriber {
    constructor({
        recording,
        channelId,
        bot,
        minIntervalMs = 3000,
        minPackets = 100,
        pauseThresholdMs = 4000,
        maxChunkChars = 500,
    }) {
        this.recording = recording;
        this.channelId = channelId;
        this.bot = bot;
        this.minIntervalMs = minIntervalMs;
        this.minPackets = minPackets;
        this.pauseThresholdMs = pauseThresholdMs;
        this.maxChunkChars = maxChunkChars;
        this.filePath = `${recording.fileBase}.data`;
        this.position = 0;
        this.buffers = new Map();   // streamNo -> { chunks: string[], lastPacketAt, msgId, label, userId, mention }
        this.lastTickAt = 0;
        this.timer = null;
        this.running = false;
        this.startedAt = Date.now();
        this.aliases = new Map();
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.startedAt = Date.now();
        this.timer = setInterval(() => {
            this.tick().catch((e) => log(`realtime tick err: ${e.message}`));
        }, 500);
    }

    stop() {
        this.running = false;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    discardUser(userId) {
        for (const [streamNo, owner] of this._streamToUser().entries()) {
            if (owner.userId !== userId) continue;
            const buf = this.buffers.get(streamNo);
            if (buf) {
                buf.packets = [];
                buf.chunks = [];
                buf.chunkTimes = [];
            }
            this.buffers.delete(streamNo);
        }
        if (this.recording) {
            this.recording.transcriptPreview = this._buildTranscriptForWidget();
            this.recording.updateMessage?.().catch(() => {});
        }
    }

    _streamToUser() {
        const map = new Map();
        for (const [uid, u] of Object.entries(this.recording.users || {})) {
            map.set(u.track, { userId: uid, username: u.username, globalName: u.globalName });
        }
        return map;
    }

    async _newBuf(streamNo) {
        const owner = this._streamToUser().get(streamNo);
        let identity = null;
        if (owner?.userId && this.recording?.channel?.guild?.id) {
            if (!this.aliases.has(owner.userId)) this.aliases.set(owner.userId, `Speaker ${String.fromCharCode(65 + this.aliases.size)}`);
            identity = await resolveTranscriptIdentity(this.recording.channel.guild.id, owner.userId, owner, this.aliases.get(owner.userId));
        }
        return {
            streamNo,
            packets: [],
            chunks: [],
            // Parallel to chunks: wall-time (ms since recording start) of when
            // each chunk slot was FIRST created. Continuation merges update the
            // chunk text but leave chunkTimes[len-1] untouched.
            chunkTimes: [],
            lastPacketAt: Date.now(),
            firstPacketAt: null,
            msgId: null,
            label: identity?.displayName || (owner ? (owner.globalName || owner.username) : `stream#${streamNo}`),
            userId: identity?.persistedUserId || null,
            mention: identity?.mention || `stream#${streamNo}`,
        };
    }

    _buildMessage(buf) {
        const header = `**${buf.mention}**:`;
        const body = buf.chunks.map((c) => `> ${c}`).join('\n');
        return `${header}\n${body}`;
    }

    _truncateChunks(buf) {
        // If the message is getting too long, drop the oldest chunk(s).
        while (buf.chunks.length > 1) {
            const m = this._buildMessage(buf);
            if (m.length <= 1900) return m;
            buf.chunks.shift();
        }
        return this._buildMessage(buf);
    }

    _buildTranscriptForWidget() {
        const lines = [];
        for (const [, buf] of this.buffers.entries()) {
            if (buf.chunks.length === 0) continue;
            const ts = msToTime((buf.lastPacketAt || Date.now()) - this.startedAt);
            const lastChunk = buf.chunks[buf.chunks.length - 1];
            lines.push(`**${buf.mention}** ${ts}: ${lastChunk}`);
        }
        return lines.join('\n');
    }

    async _post(buf) {
        // Update the recording widget with transcript text
        if (this.recording && !this.recording.closing) {
            this.recording.transcriptPreview = this._buildTranscriptForWidget();
            this.recording.updateMessage().catch(() => {});
        }
        // Also post/edit a standalone message if channelId is set
        if (!this.channelId) return;
        const content = this._truncateChunks(buf);
        if (buf.msgId) {
            await editDiscord(this.bot, this.channelId, buf.msgId, content);
        } else {
            const msg = await postDiscord(this.bot, this.channelId, content);
            if (msg) buf.msgId = msg.id;
        }
    }

    async tick() {
        if (!this.running) return;
        let data;
        try {
            data = await fsp.readFile(this.filePath);
        } catch (e) { return; }
        if (data.length <= this.position) return;
        const newData = data.slice(this.position);
        this.position = data.length;
        const byStream = parseOggPacketsByStream(newData);
        const now = Date.now();
        for (const [streamNo, packets] of byStream.entries()) {
            let buf = this.buffers.get(streamNo);
            if (!buf) {
                buf = await this._newBuf(streamNo);
                this.buffers.set(streamNo, buf);
            }
            buf.lastPacketAt = now;
            if (buf.firstPacketAt === null) buf.firstPacketAt = now;
            buf.packets.push(...packets);
        }
        if (now - this.lastTickAt < this.minIntervalMs) return;
        this.lastTickAt = now;
        for (const [streamNo, buf] of this.buffers.entries()) {
            if (buf.packets.length < this.minPackets) continue;
            await this._emitPartial(streamNo, buf, now);
        }
    }

    // Append a new chunk with its wall-time. `wallMs` is the absolute Date.now()
    // of when this chunk's speech was received. We convert to recording-relative
    // ms by subtracting this.startedAt.
    _pushChunk(buf, text, wallMs) {
        const rel = (wallMs || Date.now()) - this.startedAt;
        buf.chunks.push(text);
        buf.chunkTimes.push(rel);
    }

    async _emitPartial(streamNo, buf, now) {
        const tmpDir = await fsp.mkdtemp(path.join(require('os').tmpdir(), 'craigrt-'));
        const wavPath = path.join(tmpDir, `${streamNo}.wav`);
        const builder = new OggBuilder();
        builder.addPackets(buf.packets);
        builder.finalize();
        try {
            await oggToWav(builder.toBuffer(), wavPath);
            const payload = await transcribeWav(wavPath, { cache: this.recording?.privacySettings?.cacheTranscriptions !== false });
            const newText = (payload.text || '').trim();
            if (!newText) return;
            // Detect the "is this a new utterance" boundary: by default
            // the last partial was emitted < pauseThresholdMs ago, so we
            // consider this a continuation. The per-partial cadence is
            // 3 s; we add the minimum inter-packet gap (250 ms) as a
            // margin: any gap > pauseThresholdMs between per-buffer
            // chunks means the user paused.
            const gap = now - (buf._lastEmittedAt || 0);
            const isNewUtterance = buf.chunks.length === 0
                || gap > this.pauseThresholdMs
                || buf.packets.length < 30;  // short burst = first audio after pause

            if (isNewUtterance) {
                // New chunk. Trim a leading common prefix against the
                // previous chunk (if any) in case Whisper picked up a
                // small overlap across the pause.
                if (buf.chunks.length > 0) {
                    const prev = buf.chunks[buf.chunks.length - 1];
                    const cp = commonPrefix(prev, newText);
                    const tail = newText.slice(cp).trim();
                    if (tail) this._pushChunk(buf, tail, now);
                    // else: completely duplicate, skip
                } else {
                    this._pushChunk(buf, newText, now);
                }
            } else {
                // Continuation of the current burst. Whisper just gave us
                // a fuller transcription of the running buffer. Detect
                // the longest common prefix against the last chunk and
                // keep just the new tail.
                if (buf.chunks.length === 0) {
                    this._pushChunk(buf, newText, now);
                } else {
                    const last = buf.chunks[buf.chunks.length - 1];
                    const cp = commonPrefix(last, newText);
                    // Require the overlap to be substantial so we don't
                    // accidentally drop a fresh utterance that happens
                    // to start with the same words as the previous one.
                    if (cp >= last.length * 0.4 || cp >= 4) {
                        const tail = newText.slice(cp).trim();
                        if (tail) {
                            // Hard cap per chunk to keep messages sane.
                            if (last.length + tail.length > this.maxChunkChars) {
                                this._pushChunk(buf, tail, now);
                            } else {
                                // Merge into the existing slot — preserve the
                                // original chunkTime (when this slot started).
                                buf.chunks[buf.chunks.length - 1] = (last + ' ' + tail).trim();
                            }
                        }
                    } else {
                        // No meaningful overlap: treat as a new chunk.
                        this._pushChunk(buf, newText, now);
                    }
                }
            }
            buf._lastEmittedAt = now;
            // Keep last 30 packets (~75 ms) so the next partial has
            // overlap context to align the prefix.
            buf.packets = buf.packets.slice(-30);
            log(`realtime ${this.recording.id.slice(0, 6)}/${buf.label}: ${newText.slice(0, 80)}`);
            await this._post(buf);
        } catch (e) {
            log(`realtime partial err for stream ${streamNo}: ${e.message}`);
        } finally {
            await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    }

    // Final flush on stop. Re-transcribes the final tail buffer for
    // each user, edits the per-user live message one last time, and
    // returns an ARRAY of interleaved chronological lines like:
    //   "[mm:ss] **@user**: text"
    // sorted by when each chunk's speech was received.
    async finalFlush() {
        this.stop();
        const streamToUser = this._streamToUser();
        // Per-user edited-message snapshots (one summary per user, for the
        // live messages we EDIT in place).
        const perUserBlocks = [];
        // Chronological entries collected across all users for interleaving.
        const entries = [];  // { t, mention, label, text }

        for (const [streamNo, buf] of this.buffers.entries()) {
            if (buf.packets.length >= 60) {
                const tmpDir = await fsp.mkdtemp(path.join(require('os').tmpdir(), 'craigrt-'));
                const wavPath = path.join(tmpDir, `final-${streamNo}.wav`);
                const builder = new OggBuilder();
                builder.addPackets(buf.packets);
                builder.finalize();
                try {
                    await oggToWav(builder.toBuffer(), wavPath);
                    const payload = await transcribeWav(wavPath, { cache: this.recording?.privacySettings?.cacheTranscriptions !== false });
                    const text = (payload.text || '').trim();
                    if (text) {
                        // Time for the tail flush: use the last received packet's
                        // wall time, since Date.now() is post-stop and would skew.
                        const tailWall = buf.lastPacketAt || Date.now();
                        if (buf.chunks.length === 0) {
                            this._pushChunk(buf, text, tailWall);
                        } else {
                            const last = buf.chunks[buf.chunks.length - 1];
                            const cp = commonPrefix(last, text);
                            if (cp >= last.length * 0.4 || cp >= 4) {
                                const tail = text.slice(cp).trim();
                                if (tail) {
                                    if (last.length + tail.length > this.maxChunkChars) {
                                        this._pushChunk(buf, tail, tailWall);
                                    } else {
                                        buf.chunks[buf.chunks.length - 1] = (last + ' ' + tail).trim();
                                    }
                                }
                            } else {
                                this._pushChunk(buf, text, tailWall);
                            }
                        }
                    }
                } catch (e) { /* ignore */ }
                finally { await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {}); }
            }
            const owner = streamToUser.get(streamNo);
            const mention = owner?.userId ? `<@${owner.userId}>` : buf.label;
            // Edit the per-user live message one last time (keeps UX where each
            // user has their own growing thread during the recording).
            if (buf.chunks.length > 0) {
                const body = buf.chunks.map((c) => `> ${c}`).join('\n');
                if (buf.msgId && this.channelId) {
                    await editDiscord(this.bot, this.channelId, buf.msgId, `**${mention}**:\n${body}`).catch(() => {});
                }
                perUserBlocks.push(`**${mention}**:\n${body}`);
            }
            // Collect entries for chronological interleaved output.
            for (let i = 0; i < buf.chunks.length; i++) {
                const t = buf.chunkTimes[i] ?? ((buf.firstPacketAt || this.startedAt) - this.startedAt);
                entries.push({ t, mention, label: buf.label, text: buf.chunks[i] });
            }
        }
        // Sort all entries across users by their relative start time.
        entries.sort((a, b) => a.t - b.t);
        // Render with [mm:ss] prefix.
        const lines = entries.map((e) => `${msToTime(e.t)} **${e.mention}**: ${e.text}`);
        // Save interleaved transcript to file for download.
        if (lines.length > 0) {
            try {
                const outDir = process.env.CRAIG_TRANSCRIBE_OUT_DIR || path.join(__dirname, '..', '..', '..', '..', 'var', 'craig-transcripts');
                const jsonlPath = path.join(outDir, `${this.recording.id}.jsonl`);
                const entry = {
                    recording_id: this.recording.id,
                    wall_ts: Date.now(),
                    entries,
                    whisper: { text: lines.join('\n') },
                };
                await fsp.mkdir(outDir, { recursive: true }).catch(() => {});
                await fsp.appendFile(jsonlPath, JSON.stringify(entry) + '\n').catch(() => {});
            } catch (e) { /* ignore */ }
        }
        // Update widget with final interleaved transcript.
        if (this.recording && !this.recording.closing) {
            this.recording.transcriptPreview = lines.join('\n').slice(0, 1800);
            this.recording.updateMessage().catch(() => {});
        }
        return lines;
    }

    static async purgeAudioFiles(recording) {
        const base = recording.fileBase;
        const suffixes = ['.data', '.header1', '.header2', '.info', '.users', '.log', '.ogg'];
        for (const s of suffixes) {
            await fsp.unlink(base + s).catch(() => { /* file may not exist */ });
        }
    }
}

module.exports = { RealtimeTranscriber, commonPrefix };
