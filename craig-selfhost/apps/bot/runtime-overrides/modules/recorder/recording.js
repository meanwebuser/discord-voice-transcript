"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WarningState = exports.RecordingState = exports.NOTE_TRACK_NUMBER = void 0;
const opus_1 = require("@discordjs/opus");
const axios_1 = __importDefault(require("axios"));
const common_tags_1 = require("common-tags");
const dayjs_1 = __importDefault(require("dayjs"));
const duration_1 = __importDefault(require("dayjs/plugin/duration"));
const eris_1 = __importDefault(require("eris"));
const promises_1 = require("fs/promises");
const nanoid_1 = require("nanoid");
const path_1 = __importDefault(require("path"));
const slash_create_1 = require("slash-create");
const influx_1 = require("../../influx");
const prisma_1 = require("../../prisma");
const recordingPrivacyStorage_1 = require("../../recordingPrivacyStorage");
const recordingPanel_1 = require("../../recordingPanel");
const audioRetention_1 = require("../../audioRetention");
const privacy_1 = require("../../privacy");
const util_1 = require("../../util");
const protocol_1 = require("./protocol");
const webapp_1 = require("./webapp");
const writer_1 = __importDefault(require("./writer"));
dayjs_1.default.extend(duration_1.default);
const opus = new opus_1.OpusEncoder(48000, 2);
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const recNanoid = (0, nanoid_1.customAlphabet)(alphabet, 12);
const recIndicator = / *!?\[RECORDING\] */;
const opusSilenceFrame = Buffer.from([0xf8, 0xff, 0xfe]);
exports.NOTE_TRACK_NUMBER = 65536;
const USER_HARD_LIMIT = 10000;
const MAX_LATENCY_WARNING = 500;
const ENCRYPTION_RECOVERY_STOP_THRESHOLD = 5;
const BAD_MESSAGE_CODES = [
    404,
    10003,
    10008,
    20009,
    40004,
    50001,
    50005,
    50006,
    50008,
    50013,
    50014,
    50021
];
var RecordingState;
(function (RecordingState) {
    RecordingState[RecordingState["IDLE"] = 0] = "IDLE";
    RecordingState[RecordingState["CONNECTING"] = 1] = "CONNECTING";
    RecordingState[RecordingState["RECONNECTING"] = 2] = "RECONNECTING";
    RecordingState[RecordingState["RECORDING"] = 3] = "RECORDING";
    RecordingState[RecordingState["ERROR"] = 4] = "ERROR";
    RecordingState[RecordingState["ENDED"] = 5] = "ENDED";
})(RecordingState || (exports.RecordingState = RecordingState = {}));
var WarningState;
(function (WarningState) {
    WarningState[WarningState["DEAFENED"] = 0] = "DEAFENED";
    WarningState[WarningState["MOVED"] = 1] = "MOVED";
    WarningState[WarningState["SILENT"] = 2] = "SILENT";
})(WarningState || (exports.WarningState = WarningState = {}));
class Recording {
    constructor(recorder, channel, user, auto = false) {
        this.id = recNanoid();
        this.accessKey = (0, nanoid_1.nanoid)(6);
        this.deleteKey = (0, nanoid_1.nanoid)(6);
        this.ennuiKey = (0, nanoid_1.nanoid)(6);
        this.active = false;
        this.started = false;
        this.closing = false;
        this.autorecorded = false;
        this.state = RecordingState.IDLE;
        this.warningState = null;
        this.connection = null;
        this.receiver = null;
        this.messageChannelID = null;
        this.messageID = null;
        this.transcriptPreview = null;
        this.startTime = null;
        this.startedAt = null;
        this.createdAt = new Date();
        this.logs = [];
        this.lastMessageError = null;
        this.rewards = null;
        this.privacySettings = privacy_1.PRESETS.quick;
        this.users = {};
        this.userPackets = {};
        this.usersWarned = [];
        this.trackNo = 1;
        this.notePacketNo = 0;
        this.bytesWritten = 0;
        this.hardLimitHit = false;
        this.writer = null;
        this.sizeLimit = 0;
        this.lastSize = 0;
        this.usedMinutes = 0;
        this.unusedMinutes = 0;
        this.latency = null;
        this.silenceWarned = false;
        this.maintenceWarned = false;
        this.latencyWarned = false;
        this.zeroPacketWarned = false;
        this.encryptionRecoveryAttempts = 0;
        this.encryptionStopIssued = false;
        this.recorder = recorder;
        this.channel = channel;
        this.user = user;
        this.autorecorded = auto;
        this.sizeLimit = this.recorder.client.config.craig.sizeLimit;
    }
    async sanityCheckIdClashing() {
        if (await prisma_1.prisma.recording.count({ where: { id: this.id } })) {
            this.id = recNanoid();
            await this.sanityCheckIdClashing();
        }
    }
    async sendWarning(text, pushToActivity = true) {
        if (pushToActivity)
            this.pushToActivity(`⚠️ ${text}`);
        if (this.messageChannelID && this.messageID) {
            const okay = await this.recorder.client.bot
                .createMessage(this.messageChannelID, {
                messageReference: {
                    channelID: this.messageChannelID,
                    messageID: this.messageID
                },
                content: `⚠️ <@${this.user.id}>: ${text}`,
                allowedMentions: {
                    users: [this.user.id],
                    roles: false,
                    everyone: false
                }
            })
                .then(() => true)
                .catch(() => false);
            if (okay)
                return;
        }
        const dmChannel = await this.user.getDMChannel().catch(() => null);
        if (dmChannel)
            await dmChannel.createMessage(`⚠️ Warning for recording \`${this.id}\`: ${text}`).catch(() => null);
    }
    async start(parsedRewards, webapp = false) {
        await this.sanityCheckIdClashing();
        this.privacySettings = await (0, privacy_1.getGuildPrivacy)(this.channel.guild.id);
        this.recorder.logger.info(this.privacySettings.preset === 'strict' ? `Starting strict recording ${this.id}` : `Starting recording ${this.id} by ${this.user.username}#${this.user.discriminator} (${this.user.id})`);
        this.state = RecordingState.CONNECTING;
        try {
            await this.connect();
        }
        catch (e) {
            this.recorder.logger.error(`Failed to connect to ${this.channel.name} (${this.channel.id}) in ${this.channel.guild.name} (${this.channel.guild.id}) by ${this.user.username}#${this.user.discriminator} (${this.user.id})`, e);
            this.state = RecordingState.ERROR;
            this.stateDescription =
                'Failed to connect to your channel, try again later. If the issue persists, report it in the [support server](<https://discord.gg/craig>).';
            await this.stop(true);
            await this.pushToActivity('Failed to connect!');
            if (this.lastMessageError && this.messageID)
                await this.updateMessage();
            return;
        }
        this.startTime = process.hrtime();
        this.startedAt = new Date();
        const fileBase = (0, recordingPrivacyStorage_1.selectRecordingFileBase)({ preset: this.privacySettings.preset, recordingId: this.id, persistentRoot: this.recorder.recordingPath, strictRoot: process.env.CRAIG_STRICT_RECORDING_ROOT || '/dev/shm/craig-strict' });
        await (0, promises_1.mkdir)(path_1.default.dirname(fileBase), { recursive: true, mode: 0o700 });
        // PATCHED: store on this for downstream consumers (transcribe.js etc.)
        this.fileBase = fileBase;
        const { tier, rewards } = parsedRewards;
        this.rewards = { tier, rewards };
        // PATCHED: persist active-recording state so we can resume after
        // a crash/restart. Cleared in stop(). Read in recorder.onReady().
        try {
            const { writeActiveState } = require('./recovery');
            if (this.privacySettings.preset !== 'strict') await writeActiveState({
                recordingId: this.id,
                guildId: this.channel.guild.id,
                channelId: this.channel.id,
                userId: this.user.id,
                startedAt: this.startedAt.toISOString(),
                messageChannelID: this.messageChannelID || null,
                fileBase,
                autorecorded: !!this.autorecorded,
            });
        } catch (e) {
            this.recorder.logger.error('failed to persist active-recording state', e);
        }
        if (rewards.sizeLimitMult)
            this.sizeLimit *= rewards.sizeLimitMult;
        await (0, promises_1.writeFile)(fileBase + '.info', JSON.stringify((0, recordingPrivacyStorage_1.sanitizeRecordingInfo)({ preset: this.privacySettings.preset, metadata: {
            format: 1,
            key: this.accessKey,
            delete: this.deleteKey,
            guild: this.channel.guild.name,
            autorecorded: this.autorecorded,
            guildExtra: {
                name: this.channel.guild.name,
                id: this.channel.guild.id,
                icon: this.channel.guild.dynamicIconURL('png', 256)
            },
            channel: this.channel.name,
            channelExtra: {
                name: this.channel.name,
                id: this.channel.id,
                type: this.channel.type
            },
            requester: this.user.discriminator === '0' ? this.user.username : this.user.username + '#' + this.user.discriminator,
            requesterExtra: {
                username: this.user.username,
                globalName: this.user.globalName,
                discriminator: this.user.discriminator,
                avatar: this.user.dynamicAvatarURL('png', 256)
            },
            requesterId: this.user.id,
            clientId: this.recorder.client.bot.user.id,
            startTime: this.startedAt.toISOString(),
            expiresAfter: rewards.downloadExpiryHours,
            features: rewards.features.reduce((acc, cur) => ({ ...acc, [cur]: true }), {})
        } })), { encoding: 'utf8', mode: 0o600 });
        this.writer = new writer_1.default(this, fileBase);
        this.writeToLog(`Connected to channel ${this.connection?.channelID} at ${this.connection?.endpoint}`);
        // PATCHED: start the realtime per-user transcriber. It tails
        // this.fileBase+'.data', groups Opus packets by stream_no, and
        // posts a "user: text" message to the configured channel that
        // gets edited in place as more audio arrives. On stop(),
        // finalFlush() re-transcribes any un-emitted tail and we
        // delete the .data / .ogg files so we don't keep voice
        // recordings on disk.
        try {
            const { RealtimeTranscriber } = require('../realtime_transcribe');
            const channelId = this.messageChannelID || null;
            this.realtimeTranscriber = new RealtimeTranscriber({
                recording: this,
                channelId,
                bot: this.recorder.client.bot,
            });
            this.realtimeTranscriber.start();
        } catch (e) {
            this.recorder.logger.error('realtime transcriber failed to start', e);
        }
        this.timeout = setTimeout(async () => {
            if (this.state !== RecordingState.RECORDING)
                return;
            this.writeToLog('Timeout reached, stopping recording');
            this.stateDescription = `⚠️ You've reached the maximum time limit of ${rewards.recordHours} hours for this recording.`;
            this.sendWarning(`You've reached the maximum time limit of ${rewards.recordHours} hours for this recording.`, false);
            await this.stop();
        }, rewards.recordHours * 60 * 60 * 1000);
        this.usageInterval = setInterval(async () => {
            if (this.state !== RecordingState.RECORDING)
                return;
            if (this.bytesWritten !== this.lastSize) {
                this.lastSize = this.bytesWritten;
                this.usedMinutes++;
                this.unusedMinutes = 0;
                return;
            }
            this.unusedMinutes++;
            if (this.usedMinutes === 0) {
                this.stateDescription = "⚠️ I haven't received any audio from anyone!";
                this.sendWarning("I haven't received any audio from anyone in this recording, try switching to a different voice region if this problem persists.", false);
                await this.stop();
            }
            else if (this.unusedMinutes === 5 && !this.silenceWarned) {
                this.silenceWarned = true;
                this.sendWarning("Hello? I haven't heard anything for five minutes. Make sure to stop the recording if you are done! If you are taking a break, disregard this message.");
            }
        }, 60000);
        this.active = true;
        this.started = true;
        await this.playNowRecording();
        this.updateMessage();
        await prisma_1.prisma.recording.create({
            data: {
                id: this.id,
                accessKey: this.accessKey,
                deleteKey: this.deleteKey,
                userId: this.user.id,
                channelId: this.channel.id,
                guildId: this.channel.guild.id,
                clientId: this.recorder.client.bot.user.id,
                shardId: this.recorder.client.shard.id ?? -1,
                rewardTier: tier,
                autorecorded: this.autorecorded,
                expiresAt: new Date(this.startedAt.valueOf() + rewards.downloadExpiryHours * 60 * 60 * 1000),
                createdAt: this.startedAt
            }
        });
        if (webapp && this.recorder.client.config.craig.webapp.on)
            this.webapp = new webapp_1.WebappClient(this, parsedRewards);
        (0, influx_1.onRecordingStart)(this.user.id, this.channel.guild.id, this.autorecorded);
    }
    async stop(internal = false, userID) {
        try {
            clearTimeout(this.timeout);
            clearInterval(this.usageInterval);
            this.active = false;
            // PATCHED: clear persistent active-recording state on stop so
            // we don't try to "resume" a recording we just intentionally
            // stopped. Idempotent.
            try {
                const { clearActiveState } = require('./recovery');
                await clearActiveState();
            } catch (e) { /* never let recovery bookkeeping break stop */ }
            this.recorder.logger.info(`Stopping recording ${this.id} by ${this.user.username}#${this.user.discriminator} (${this.user.id})${internal ? ' internally' : ''}${userID ? ` by ${userID}` : ''}`);
            if (!internal) {
                this.state = RecordingState.ENDED;
                if (userID)
                    this.pushToActivity(`Recording stopped by <@${userID}>.`);
                else
                    this.updateMessage();
            }
            this.channel.leave();
            for (const userID in this.userPackets) {
                const user = this.users[userID];
                this.flush(user, this.userPackets[userID].length);
            }
            this.closing = true;
            this.webapp?.close(protocol_1.WebappOpCloseReason.RECORDING_ENDED);
            await (0, util_1.wait)(200);
            await this.writer?.end();
            this.recorder.recordings.delete(this.channel.guild.id);
            // PATCHED: stop the realtime ticker, flush the tail of
            // speech that didn't get a partial emit, then delete the
            // .data / .ogg files. The transcribeRecording() call
            // remains as a fallback for the case where realtime never
            // ran (e.g. CRAIG_TRANSCRIBE_ENABLED=0).
            const finalLines = [];
            let transcriptionCompleted = false;
            try {
                if (this.realtimeTranscriber) {
                    const lines = await this.realtimeTranscriber.finalFlush();
                    finalLines.push(...lines);
                    transcriptionCompleted = true;
                }
            } catch (e) {
                this.recorder.logger.error('realtime finalFlush failed', e);
            }
            // Build a "transcript done" summary so the channel has a
            // single canonical post when the recording ends.
            try {
                if (finalLines.length && this.realtimeTranscriber?.channelId) {
                    const { postDiscord } = require('../transcribe');
                    const header = `🎙️ Расшифровал \`${this.id.slice(0, 8)}\``;
                    const body = finalLines.join('\n\n');
                    const full = `${header}\n${'─'.repeat(20)}\n${body}`;
                    for (let i = 0; i < full.length; i += 1900) {
                        await postDiscord(this.realtimeTranscriber.bot, this.realtimeTranscriber.channelId, full.slice(i, i + 1900));
                    }
                }
            } catch (e) {
                this.recorder.logger.error('summary post failed', e);
            }
            // Fallback: if realtime produced no lines, run the full
            // transcribe (reads .data, Whisper per user, posts).
            if (finalLines.length === 0) {
                try {
                    const { transcribeRecording } = require('../transcribe');
                    await transcribeRecording(this);
                    transcriptionCompleted = true;
                } catch (e) {
                    this.recorder.logger.error(`transcribe fallback failed for ${this.id}`, e);
                }
            }
            try {
                const privacy = await (0, privacy_1.getGuildPrivacy)(this.channel.guild.id);
                const cleanup = await (0, audioRetention_1.cleanupRecordingAudio)({
                    fileBase: this.fileBase,
                    deleteAudioAfterTranscription: privacy.deleteAudioAfterTranscription,
                    transcriptionCompleted,
                    deleteOnError: privacy.deleteAudioOnTranscriptionError,
                });
                if (cleanup.deleted)
                    this.recorder.logger.info(`Deleted raw audio for ${this.id} after transcription`);
            }
            catch (e) {
                this.recorder.logger.error(`Failed to apply audio retention for ${this.id}`, e);
            }
            if (this.rewards && this.startedAt && this.started)
                await prisma_1.prisma.recording
                    .upsert({
                    where: { id: this.id },
                    update: { endedAt: new Date() },
                    create: {
                        id: this.id,
                        accessKey: this.accessKey,
                        deleteKey: this.deleteKey,
                        userId: this.user.id,
                        channelId: this.channel.id,
                        guildId: this.channel.guild.id,
                        clientId: this.recorder.client.bot.user.id,
                        shardId: this.recorder.client.shard.id ?? -1,
                        rewardTier: this.rewards.tier,
                        autorecorded: this.autorecorded,
                        expiresAt: new Date(this.startedAt.valueOf() + this.rewards.rewards.downloadExpiryHours * 60 * 60 * 1000),
                        createdAt: this.startedAt,
                        endedAt: new Date()
                    }
                })
                    .catch((e) => this.recorder.logger.error(`Error writing end date to recording ${this.id}`, e));
            if (this.startedAt && this.startTime) {
                const timestamp = process.hrtime(this.startTime);
                const time = timestamp[0] * 1000 + timestamp[1] / 1000000;
                await (0, influx_1.onRecordingEnd)(this.user.id, this.channel.guild.id, this.startedAt, time, this.autorecorded, !!this.webapp, false).catch(() => { });
            }
            if (this.recorder.client.config.craig.removeNickname) {
                const selfUser = await (0, util_1.getSelfMember)(this.channel.guild, this.recorder.client.bot);
                if (selfUser && selfUser.nick && recIndicator.test(selfUser.nick))
                    try {
                        await this.recorder.client.bot.editGuildMember(this.channel.guild.id, '@me', { nick: selfUser.nick.replace(recIndicator, '').trim() || null }, 'Removing recording status');
                    }
                    catch (e) {
                        this.recorder.logger.error('Failed to change nickname', e);
                    }
            }
            if (this.started)
                await this.uploadToDrive().catch((e) => this.recorder.logger.error(`Failed to upload recording ${this.id} to ${this.user.id}`, e));
        }
        catch (e) {
            this.recorder.logger.error(`Failed to stop recording ${this.id} by ${this.user.username}#${this.user.discriminator} (${this.user.id})`, e);
            this.recorder.recordings.delete(this.channel.guild.id);
        }
    }
    async uploadToDrive() {
        const user = await prisma_1.prisma.user.findUnique({ where: { id: this.user.id } });
        if (!user || !user.driveEnabled)
            return;
        await this.recorder.uploader.upload(this.id, this.user.id, user.driveService);
    }
    async connect() {
        const alreadyConnected = this.recorder.client.bot.voiceConnections.has(this.channel.guild.id);
        if (alreadyConnected)
            this.recorder.logger.warn(`Recording ${this.id} (channel: ${this.channel.id}, server: ${this.channel.guild.id}) was already connected`);
        if (!alreadyConnected) {
            this.connection?.removeAllListeners('connect');
            this.connection?.removeAllListeners('disconnect');
            this.connection?.removeAllListeners('resumed');
            this.connection?.removeAllListeners('error');
            this.connection?.removeAllListeners('warn');
            this.connection?.removeAllListeners('debug');
            this.connection?.removeAllListeners('pong');
            this.connection?.removeAllListeners('ready');
            this.connection?.removeAllListeners('transitioned');
            this.connection?.removeAllListeners('unknown');
            this.receiver?.removeAllListeners('data');
        }
        const connection = await this.channel.join({ opusOnly: true });
        if (!alreadyConnected) {
            connection.on('ready', this.onConnectionReady.bind(this));
            connection.on('connect', this.onConnectionConnect.bind(this));
            connection.on('disconnect', this.onConnectionDisconnect.bind(this));
            connection.on('pong', this.onConnectionPong.bind(this));
            connection.on('resumed', this.onConnectionResumed.bind(this));
            connection.on('unknown', this.onConnectionUnknown.bind(this));
            connection.on('transitioned', (transitionId) => {
                const session = this.connection?.daveSession;
                this.writeToLog(`DAVE session transitioned to ${transitionId} (v${this.connection?.daveProtocolVersion}, users: ${session?.getUserIds().join(', ')})`, 'connection');
            });
            connection.on('error', (err) => {
                this.writeToLog(`Error: ${err}`, 'connection');
                this.recorder.logger.error(`Error in connection for recording ${this.id}`, err);
            });
            connection.on('warn', this.onConnectionWarn.bind(this));
            connection.on('debug', (m) => {
                this.writeToLog(`Debug: ${m}`, 'connection');
                this.recorder.logger.debug(`Recording ${this.id}`, m);
            });
        }
        if (!alreadyConnected || !this.connection || !this.receiver) {
            const receiver = connection.receive('opus');
            receiver.on('data', this.onData.bind(this));
            this.receiver = receiver;
            this.connection = connection;
        }
        connection.sendWS(16, {});
        const reconnected = this.state === RecordingState.RECONNECTING;
        this.state = RecordingState.RECORDING;
        if (reconnected)
            this.pushToActivity('Reconnected.');
    }
    async retryConnect() {
        for (let i = 1; i < 4; i++) {
            this.writeToLog(`Trying to reconnect (attempt ${i})`, 'connection');
            try {
                await (0, util_1.wait)(500);
                await this.connect();
                break;
            }
            catch (e) {
                this.writeToLog(`Reconnection attempt ${i} failed: ${e}`, 'connection');
            }
        }
        if (this.state !== RecordingState.RECORDING) {
            this.pushToActivity('Failed to reconnect after 3 tries.', false);
            this.sendWarning('I could not reconnect properly to the voice channel after 3 tries. Please restart the recording, and if this problem persists, please join the support server.', false);
            this.recorder.logger.warn(`Recording ${this.id} could not properly reconnect`);
            try {
                await this.stop();
            }
            catch (e) {
                this.recorder.logger.debug(`Recording ${this.id} failed to stop after failed reconnect`, e);
            }
        }
    }
    async playNowRecording() {
        const fileName = this.recorder.client.config.craig.alistair ? 'nowrecording_alistair.opus' : 'nowrecording.opus';
        const filePath = this.recorder.client.config.craig.nowRecordingOpus || path_1.default.join(__dirname, '../../../data', fileName);
        try {
            await (0, promises_1.access)(filePath);
            this.connection.play(filePath, { format: 'ogg' });
        }
        catch (e) { }
    }
    async onVoiceStateUpdate(member, oldState) {
        if (member.id === this.recorder.client.bot.user.id) {
            if (member.voiceState.deaf && !oldState.deaf) {
                this.warningState = WarningState.DEAFENED;
                this.stateDescription = 'The bot has been deafened! Please undeafen me to continue recording.';
                this.pushToActivity('I was deafened!');
            }
            else if (!member.voiceState.deaf && oldState.deaf && this.warningState === WarningState.DEAFENED) {
                this.warningState = null;
                delete this.stateDescription;
                this.pushToActivity('I was undeafened.');
            }
            this.logWrite(`${new Date().toISOString()}: Bot's voice state updated ${JSON.stringify(member.voiceState)} -> ${JSON.stringify(oldState)}\n`);
        }
    }
    async onConnectionConnect() {
        if (!this.active)
            return;
        this.writeToLog(`Connected to channel ${this.connection.channelID} at ${this.connection.endpoint} (state=${this.connection?.ws?.readyState})`, 'connection');
        this.recorder.logger.debug(`Recording ${this.id} connected`);
        if (this.connection.channelID !== this.channel.id) {
            this.stateDescription = '⚠️ I was moved to another channel! If you want me to leave, please press the stop button.';
            return await this.stop();
        }
        else if (this.state === RecordingState.RECONNECTING) {
            this.state = RecordingState.RECORDING;
            this.pushToActivity('Reconnected.');
        }
    }
    async onConnectionReady() {
        if (!this.active)
            return;
        this.writeToLog(`Voice connection ready (state=${this.connection?.ws?.readyState}, mode=${this.connection?.mode}, dave=${this.connection?.daveProtocolVersion})`, 'connection');
        this.recorder.logger.debug(`Recording ${this.id} ready (mode=${this.connection?.mode}, dave=${this.connection?.daveProtocolVersion})`);
        this.pushToActivity('Automatically reconnected.');
        this.connection?.sendWS(16, {});
    }
    async onConnectionResumed() {
        if (!this.active)
            return;
        this.writeToLog(`Voice connection resumed (seq=${this.connection?.wsSequence})`, 'connection');
        this.recorder.logger.debug(`Recording ${this.id} resumed`);
    }
    async onConnectionPong(latency) {
        this.latency = latency;
        this.writeToLog(`Voice server latency: ${latency}ms`, 'connection');
        if (latency && latency > MAX_LATENCY_WARNING && !this.latencyWarned) {
            this.latencyWarned = true;
            this.pushToActivity(`⚠️ High voice server latency: ${latency}ms, this may cause issues with the recording.`, true);
        }
        else
            await this.updateMessage();
    }
    async onConnectionDisconnect(err) {
        if (!this.active)
            return;
        this.writeToLog(`Got disconnected, ${err}`);
        this.recorder.logger.debug(`Recording ${this.id} disconnected`, err);
        if (err) {
            this.state = RecordingState.RECONNECTING;
            if (err.message.startsWith('4006'))
                this.pushToActivity('Discord requested us to reconnect, reconnecting...');
            else
                this.pushToActivity('An error has disconnected me, reconnecting...');
            this.channel.leave();
            await this.retryConnect();
        }
        else if (this.state !== RecordingState.RECONNECTING) {
            this.pushToActivity(`The voice connection was closed, disconnecting... ([why?](https://link.snaz.in/craigstopped))`, false);
            try {
                await this.stop();
            }
            catch (e) {
                this.recorder.logger.debug(`Recording ${this.id} failed to stop after disconnect`, e);
            }
        }
    }
    async onConnectionWarn(message) {
        this.writeToLog(`Warning: ${message}`, 'connection');
        this.recorder.logger.debug(`Warning in connection for recording ${this.id}`, message);
        if (!this.active || this.encryptionStopIssued || !message.startsWith('Invalidating transition '))
            return;
        this.encryptionRecoveryAttempts++;
        this.writeToLog([
            `DAVE recovery attempt ${this.encryptionRecoveryAttempts}/${ENCRYPTION_RECOVERY_STOP_THRESHOLD}`,
            `fails=${this.connection?.consecutiveDecryptionFailures}`,
            `tolerance=${this.connection?.failureTolerance}`,
            `lastTransition=${this.connection?.lastTransitionID}`,
            `reinitializing=${this.connection?.reinitializing}`,
            `channel=${this.connection?.channelID}`,
            `endpoint=${this.connection?.endpoint?.hostname}`,
            `dave=${this.connection?.daveProtocolVersion}`
        ].join(', '), 'connection');
        if (this.encryptionRecoveryAttempts < ENCRYPTION_RECOVERY_STOP_THRESHOLD)
            return;
        const stopWarning = "Due to voice encryption issues, I could not properly hear anyone. Please switch this channel's voice region and restart the recording.";
        this.encryptionStopIssued = true;
        this.stateDescription = `⚠️ ${stopWarning}`;
        await this.sendWarning(stopWarning, false);
        await this.stop();
    }
    async onConnectionUnknown(packet) {
        if (!this.recorder.client.config.craig.systemNotificationURL)
            return;
        if (typeof packet === 'object' &&
            'op' in packet &&
            packet.op === 16 &&
            typeof packet.d === 'object' &&
            typeof packet.d.voice === 'string' &&
            typeof packet.d.rtc_worker === 'string') {
            const { voice: voiceVersion, rtc_worker: rtcWorkerVersion } = packet.d;
            const voiceEndpoint = this.connection?.endpoint?.hostname;
            this.writeToLog(`Voice version ${voiceVersion} / RTC worker version ${rtcWorkerVersion}`, 'connection');
            if (!voiceEndpoint || !voiceEndpoint.endsWith('.discord.media'))
                return this.recorder.logger.warn(`Encountered an unknown voice region endpoint: ${voiceEndpoint} (voice: ${voiceVersion}, rtc worker: ${rtcWorkerVersion})`);
            await this.recorder.pushVoiceVersions(voiceEndpoint, voiceVersion, rtcWorkerVersion);
        }
    }
    flush(user, ct) {
        let packetNo = user.packet;
        for (let i = 0; i < ct; i++) {
            const chunk = this.userPackets[user.id].shift();
            try {
                this.encodeChunk(user, user.track, packetNo, chunk);
                packetNo += 2;
            }
            catch (ex) {
                this.recorder.logger.error(`Failed to encode packet ${packetNo} for user ${user.id}`, ex);
            }
        }
        user.packet = packetNo;
    }
    increaseBytesWritten(size) {
        this.bytesWritten += size;
        if (this.sizeLimit && this.bytesWritten >= this.sizeLimit) {
            if (!this.hardLimitHit) {
                this.hardLimitHit = true;
                this.stateDescription = '⚠️ The recording has reached the size limit and has been automatically stopped.';
                this.sendWarning('The recording has reached the size limit and has been automatically stopped.', false);
                this.stop();
            }
            return true;
        }
        return false;
    }
    logWrite(message) {
        if (this.closing)
            return void this.recorder.logger.error(`Tried to write log stream while closing! (message: ${message}, recording: ${this.id})`);
        this.writer?.writeLog(message);
    }
    encodeChunk(user, streamNo, packetNo, chunk) {
        let buffer = chunk.data;
        if (buffer.length > 4 && buffer[0] === 0xbe && buffer[1] === 0xde) {
            const rtpHLen = buffer.readUInt16BE(2);
            let off = 4;
            for (let rhs = 0; rhs < rtpHLen && off < buffer.length; rhs++) {
                const subLen = (buffer[off] & 0xf) + 2;
                off += subLen;
            }
            while (off < buffer.length && buffer[off] === 0)
                off++;
            if (off >= buffer.length)
                off = buffer.length;
            buffer = buffer.slice(off);
        }
        if (packetNo % 50 === 49) {
            try {
                opus.decode(chunk.data);
            }
            catch (ex) {
                if (!(user.id in this.usersWarned)) {
                    this.pushToActivity(`⚠️ User <@${user.id}> has corrupt data! I will not be able to correctly process their audio!`);
                    this.usersWarned.push(user.id);
                }
            }
        }
        this.writer?.writeChunk(streamNo, packetNo, chunk, buffer);
    }
    async getOrCreateRecordingUser(userID) {
        if (!this.userPackets[userID])
            this.userPackets[userID] = [];
        if (this.users[userID])
            return this.users[userID];
        if (Object.keys(this.users).length >= USER_HARD_LIMIT)
            return;
        let user = this.recorder.client.bot.users.get(userID);
        this.users[userID] = {
            id: userID,
            username: user?.username ?? 'Unknown',
            discriminator: user?.discriminator ?? '0000',
            globalName: user?.globalName,
            bot: user?.bot ?? false,
            unknown: !user,
            track: this.trackNo++,
            packet: 2
        };
        const recordingUser = this.users[userID];
        this.webapp?.monitorSetConnected(recordingUser.track, `${recordingUser.username}#${recordingUser.discriminator}`, true);
        try {
            this.writeToLog(`Writing headers on track ${recordingUser.track} (${recordingUser.username}#${recordingUser.discriminator}, ${recordingUser.id})`, 'recording');
            this.writer?.writeUserHeader(recordingUser);
        }
        catch (e) {
            this.recorder.logger.error(`Failed to write headers for recording ${this.id}`, e);
            this.writeToLog(`Failed to write headers on track ${recordingUser.track} (${recordingUser.username}#${recordingUser.discriminator}): ${e}`);
        }
        if (recordingUser.unknown) {
            const member = this.channel.voiceMembers.get(userID) || (await this.channel.guild.fetchMembers({ userIDs: [userID] }))?.[0];
            recordingUser.username = member?.username ?? 'Unknown';
            recordingUser.discriminator = member?.discriminator ?? '0000';
            recordingUser.globalName = member?.user?.globalName;
            recordingUser.bot = member?.user?.bot ?? false;
            recordingUser.unknown = !member;
            if (member)
                user = member.user;
        }
        if (user) {
            try {
                const { data } = await axios_1.default.get(user.dynamicAvatarURL('png', 2048), { responseType: 'arraybuffer' });
                recordingUser.avatar = 'data:image/png;base64,' + Buffer.from(data, 'binary').toString('base64');
            }
            catch (e) {
                this.recorder.logger.warn(`Failed to fetch avatar for recording ${this.id}`, e);
                this.writeToLog(`Failed to fetch avatar for recording ${this.id}: ${e}`);
            }
            recordingUser.avatarUrl = user.dynamicAvatarURL('png', 256);
            if (recordingUser.avatarUrl)
                this.webapp?.monitorSetUserExtra(recordingUser.track, protocol_1.UserExtraType.AVATAR, recordingUser.avatarUrl);
        }
        this.writer?.writeUser(recordingUser);
        this.writeToLog(`New user ${recordingUser.username}#${recordingUser.discriminator} (${recordingUser.id}, track=${recordingUser.track})`, 'recording');
        this.pushToActivity(`<@${userID}> joined the recording.`);
        this.recorder.logger.debug(`User ${recordingUser.username}#${recordingUser.discriminator} (${userID}) joined recording ${this.id}`);
        return recordingUser;
    }
    async onData(data, userID, timestamp) {
        if (!this.active)
            return;
        if (!userID)
            return;
        if (!(await (0, privacy_1.shouldRecordUser)(this.channel.guild.id, userID)))
            return;
        if (data[0] === 0) {
            const zeroCount = data.reduce((acc, byte) => acc + (byte === 0 ? 1 : 0), 0);
            if (zeroCount >= data.length - 1) {
                if (!this.zeroPacketWarned) {
                    this.zeroPacketWarned = true;
                    this.writeToLog(`Received mostly zero audio packet from user ${userID}`, 'recording');
                }
                return;
            }
        }
        if (data.length > 0 && !data.equals(opusSilenceFrame))
            this.encryptionRecoveryAttempts = 0;
        const chunkTime = process.hrtime(this.startTime);
        const time = chunkTime[0] * 48000 + ~~(chunkTime[1] / 20833.333);
        const recordingUser = await this.getOrCreateRecordingUser(userID);
        if (!recordingUser)
            return;
        if (this.userPackets[userID].length > 0) {
            const lastPacket = this.userPackets[userID][this.userPackets[userID].length - 1];
            this.userPackets[userID].push({ data, timestamp, time });
            if (lastPacket.timestamp > timestamp)
                this.userPackets[userID].sort((a, b) => a.timestamp - b.timestamp);
        }
        else
            this.userPackets[userID].push({ data, timestamp, time });
        if (this.userPackets[userID].length >= 16)
            this.flush(recordingUser, 1);
        this.webapp?.userSpeaking(recordingUser.track);
    }
    note(note) {
        if (this.notePacketNo === 0) {
            this.writer?.writeNoteHeader();
            this.notePacketNo++;
        }
        const chunkTime = process.hrtime(this.startTime);
        const chunkGranule = chunkTime[0] * 48000 + ~~(chunkTime[1] / 20833.333);
        this.writer?.writeNote(chunkGranule, this.notePacketNo++, Buffer.from('NOTE' + note));
    }
    async pushToActivity(log, update = true) {
        if (this.startTime) {
            const timestamp = process.hrtime(this.startTime);
            const time = timestamp[0] * 1000 + timestamp[1] / 1000000;
            this.logs.push(`\`${dayjs_1.default.duration(time).format('HH:mm:ss')}\`: ${log}`);
        }
        else
            this.logs.push(`<t:${Math.floor(Date.now() / 1000)}:R>: ${log}`);
        this.logWrite(`<[Activity] ${new Date().toISOString()}>: ${log}\n`);
        if (update)
            return this.updateMessage();
    }
    writeToLog(log, type) {
        if (!this.closing)
            this.logWrite(`<[Internal:${type}] ${new Date().toISOString()}>: ${log}\n`);
    }
    get emojis() {
        return this.recorder.client.modules.get('slash').emojis;
    }
    messageContent() {
        let color = undefined;
        let title = 'Loading...';
        switch (this.state) {
            case RecordingState.IDLE: {
                color = 0x3498db;
                break;
            }
            case RecordingState.RECORDING: {
                title = '🔴 Recording...';
                if (this.warningState === null)
                    color = 0x2ecc71;
                else
                    color = 0xf1c40f;
                break;
            }
            case RecordingState.CONNECTING: {
                title = 'Connecting...';
                color = 0xf39c12;
                break;
            }
            case RecordingState.RECONNECTING: {
                title = 'Reconnecting...';
                color = 0xf39c12;
                break;
            }
            case RecordingState.ERROR: {
                title = 'An error occurred.';
                color = 0xe74c3c;
                break;
            }
            case RecordingState.ENDED: {
                title = 'Recording ended.';
                break;
            }
        }
        if (this.warningState !== null)
            switch (this.warningState) {
                case WarningState.DEAFENED: {
                    title = '⚠️ I was deafened!';
                    break;
                }
            }
        const startedTimestamp = this.startedAt ? Math.floor(this.startedAt.valueOf() / 1000) : null;
        const voiceRegion = this.connection?.endpoint?.hostname;
        return {
            flags: slash_create_1.MessageFlags.IS_COMPONENTS_V2,
            allowedMentions: {
                everyone: false,
                users: false,
                roles: false
            },
            components: [
                {
                    type: slash_create_1.ComponentType.CONTAINER,
                    accent_color: color,
                    components: [
                        {
                            type: slash_create_1.ComponentType.TEXT_DISPLAY,
                            content: (0, common_tags_1.stripIndents) `
                -# ${this.user.mention}'s recording
                ## ${title}
                ${this.stateDescription ?? ''}
              `
                        },
                        {
                            type: slash_create_1.ComponentType.SEPARATOR,
                            divider: true,
                            spacing: slash_create_1.SeparatorSpacingSize.SMALL
                        },
                        {
                            type: slash_create_1.ComponentType.TEXT_DISPLAY,
                            content: [
                                `**Recording ID:** \`${this.id}\``,
                                `**Channel:** ${this.channel.mention}`,
                                startedTimestamp ? `**Started:** <t:${startedTimestamp}:T> (<t:${startedTimestamp}:R>)` : '',
                                voiceRegion ? `**Voice Region:** ${voiceRegion.replace(/\.discord\.media$/, '')}` : '',
                                this.latency ? `**Voice Server Latency:** ${this.latency}ms${this.latency > MAX_LATENCY_WARNING ? ' ⚠️' : ''}` : ''
                            ]
                                .filter((v) => !!v)
                                .join('\n')
                        },
                        ...(this.logs.length
                            ? [
                                {
                                    type: slash_create_1.ComponentType.SEPARATOR,
                                    divider: true,
                                    spacing: slash_create_1.SeparatorSpacingSize.SMALL
                                },
                                {
                                    type: slash_create_1.ComponentType.TEXT_DISPLAY,
                                    content: `### Activity\n${this.logs.slice(-10).join('\n')}`
                                }
                            ]
                            : []),
                        ...(this.transcriptPreview
                            ? [
                                {
                                    type: slash_create_1.ComponentType.SEPARATOR,
                                    divider: true,
                                    spacing: slash_create_1.SeparatorSpacingSize.SMALL
                                },
                                {
                                    type: slash_create_1.ComponentType.TEXT_DISPLAY,
                                    content: `### Transcript\n${this.transcriptPreview}`
                                }
                            ]
                            : []),
                        {
                            type: slash_create_1.ComponentType.SEPARATOR,
                            divider: true,
                            spacing: slash_create_1.SeparatorSpacingSize.SMALL
                        },
                        {
                            type: slash_create_1.ComponentType.TEXT_DISPLAY,
                            content: `### Privacy
${(0, privacy_1.buildRecordingPrivacyNotice)(this.privacySettings)}`
                        },
                        {
                            type: slash_create_1.ComponentType.ACTION_ROW,
                            components: [
                                {
                                    type: slash_create_1.ComponentType.BUTTON,
                                    style: slash_create_1.ButtonStyle.SECONDARY,
                                    label: 'Do not record me',
                                    custom_id: `rec:${this.id}:privacy-recording-off`,
                                    disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING
                                },
                                {
                                    type: slash_create_1.ComponentType.BUTTON,
                                    style: slash_create_1.ButtonStyle.SECONDARY,
                                    label: 'Do not transcribe me',
                                    custom_id: `rec:${this.id}:privacy-transcription-off`,
                                    disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING
                                },
                                {
                                    type: slash_create_1.ComponentType.BUTTON,
                                    style: slash_create_1.ButtonStyle.SECONDARY,
                                    label: 'My privacy settings',
                                    custom_id: `rec:${this.id}:privacy-panel`
                                }
                            ]
                        },
                        {
                            type: slash_create_1.ComponentType.ACTION_ROW,
                            components: [
                                {
                                    type: slash_create_1.ComponentType.BUTTON,
                                    style: slash_create_1.ButtonStyle.DESTRUCTIVE,
                                    label: 'Stop recording',
                                    custom_id: `rec:${this.id}:stop`,
                                    disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING,
                                    emoji: this.emojis.getPartial('stop')
                                },
                                {
                                    type: slash_create_1.ComponentType.BUTTON,
                                    style: slash_create_1.ButtonStyle.PRIMARY,
                                    label: 'Add a note',
                                    custom_id: `rec:${this.id}:note`,
                                    disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING,
                                    emoji: this.emojis.getPartial('addnote')
                                },
                                ...(this.connection?.daveProtocolVersion && this.connection.daveProtocolVersion > 0
                                    ? [
                                        {
                                            type: slash_create_1.ComponentType.BUTTON,
                                            style: slash_create_1.ButtonStyle.SECONDARY,
                                            custom_id: `rec:${this.id}:e2ee`,
                                            disabled: this.state !== RecordingState.RECORDING && this.state !== RecordingState.RECONNECTING,
                                            ...(0, recordingPanel_1.normalizeButtonVisual)({
                                                label: 'Encryption info',
                                                emoji: this.emojis.getPartial('e2ee'),
                                                fallbackLabel: 'Encryption info'
                                            })
                                        }
                                    ]
                                    : [])
                            ]
                        }
                    ]
                },
                ...(![RecordingState.ENDED, RecordingState.ERROR].includes(this.state)
                    ? [
                        {
                            type: slash_create_1.ComponentType.TEXT_DISPLAY,
                            content: '-# Is this panel stuck? Try running `/join` again for a new recording panel.'
                        }
                    ]
                    : [])
            ]
        };
    }
    async updateMessage() {
        if (!this.messageChannelID || !this.messageID)
            return false;
        try {
            this.lastMessageError = null;
            await this.recorder.client.bot.editMessage(this.messageChannelID, this.messageID, this.messageContent());
            return true;
        }
        catch (e) {
            this.recorder.logger.error(`Failed to update message ${this.messageID} for recording ${this.id}`, e);
            this.writeToLog(`Failed to update message ${this.messageID} for recording ${this.id}`, 'message');
            this.lastMessageError = e;
            if (e instanceof eris_1.default.DiscordRESTError && BAD_MESSAGE_CODES.includes(e.code)) {
                this.messageChannelID = null;
                this.messageID = null;
            }
            return false;
        }
    }
}
exports.default = Recording;
//# sourceMappingURL=recording.js.map