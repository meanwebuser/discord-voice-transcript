"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const client_1 = require("@trpc/client");
const httpLink_1 = require("@trpc/client/links/httpLink");
const cron_1 = require("cron");
const dexare_1 = require("dexare");
const promises_1 = require("fs/promises");
const node_fetch_1 = __importDefault(require("node-fetch"));
const path_1 = __importDefault(require("path"));
const semver_1 = __importDefault(require("semver"));
const slash_create_1 = require("slash-create");
const influx_1 = require("../../influx");
const prisma_1 = require("../../prisma");
const persistentRetention_1 = require("../../persistentRetention");
const transcriptRetention_1 = require("../../transcriptRetention");
const strictCleanup_1 = require("../../strictCleanup");
const redis_1 = require("../../redis");
const recording_1 = require("./recording");
const voiceTest_1 = require("./voiceTest");
const RECORDING_TTL = 5 * 60 * 1000;
class RecorderModule extends dexare_1.DexareModule {
    constructor(client) {
        super(client, {
            name: 'recorder',
            description: 'Recording handler'
        });
        this.recordings = new Map();
        this.voiceTests = new Map();
        this.recordingsChecked = false;
        this.trpc = (0, client_1.createTRPCClient)({
            fetch: node_fetch_1.default,
            links: [(0, httpLink_1.httpLink)({ url: 'http://localhost:2022' })]
        });
        this.recordingPath = path_1.default.resolve(__dirname, '../../..', this.client.config.craig.recordingFolder);
        this.filePath = __filename;
        this.cron = new cron_1.CronJob('* * * * *', this.onCron.bind(this), null, false, 'America/New_York');
    }
    get uploader() {
        return this.client.modules.get('upload');
    }
    get metrics() {
        return this.client.modules.get('metrics');
    }
    async load() {
        this.registerEvent('ready', this.onReady.bind(this));
        this.registerEvent('voiceStateUpdate', this.onVoiceStateUpdate.bind(this));
        this.registerEvent('guildDelete', this.onGuildLeave.bind(this));
        this.registerEvent('guildUnavailable', this.onGuildUnavailable.bind(this));
        this.cron.start();
        try {
            await (0, promises_1.access)(this.recordingPath);
        }
        catch (e) {
            this.logger.info('Recording folder not found, creating...');
            await (0, promises_1.mkdir)(this.recordingPath);
            return;
        }
    }
    async onReady() {
        this.checkForErroredRecordings();
        await this.cleanupStrictArtifacts(true);
        await this.processRetentionQueue();
        // PATCHED: try to resume any recording that was in flight when the
        // bot last exited. State was persisted to var/run/active-recording.json
        // at recording start and removed at stop. If the file exists, Craig
        // crashed or was killed mid-recording and we should reconnect to the
        // same channel and post a short "fell at X, back at Y, resuming" note.
        try {
            await this.tryResumeActiveRecording();
        } catch (e) {
            this.logger.error('tryResumeActiveRecording failed:', e);
        }
    }
    async cleanupStrictArtifacts(removeAll = false) {
        try {
            const result = await (0, strictCleanup_1.cleanupStrictRecordingRoot)({
                root: process.env.CRAIG_STRICT_RECORDING_ROOT || '/dev/shm/craig-strict',
                removeAll,
                maxAgeMs: 60 * 60 * 1000,
            });
            if (result.deleted)
                this.logger.info(`Strict cleanup deleted=${result.deleted}`);
        }
        catch (e) {
            this.logger.error('Strict cleanup failed', e);
        }
    }
    async processRetentionQueue() {
        try {
            const result = await (0, persistentRetention_1.processDueRetentionJobs)({
                deleteFiles: transcriptRetention_1.deleteTranscriptArtifacts,
                deleteMessage: (channelId, messageId) => this.client.bot.deleteMessage(channelId, messageId),
            });
            if (result.processed || result.failed)
                this.logger.info(`Retention worker processed=${result.processed} failed=${result.failed}`);
        }
        catch (e) {
            this.logger.error('Retention worker failed', e);
        }
    }
    async tryResumeActiveRecording() {
        const { readActiveState, clearActiveState } = require('./recovery');
        const state = await readActiveState();
        if (!state) return;
        this.logger.warn(`Found active-recording state from a previous run: ${state.recordingId} (started ${state.startedAt})`);
        const { guildId, channelId, userId, recordingId, startedAt, messageChannelID, fileBase } = state;
        // 1. Verify the recording files are still on disk — if not, we can't
        //    resume (data was lost with the process). Drop the state file.
        const { promises: fsp } = require('fs');
        let hasFile = false;
        try { await fsp.access(fileBase + '.data'); hasFile = true; } catch (e) { /* missing */ }
        if (!hasFile) {
            this.logger.warn(`Cannot resume ${recordingId}: ${fileBase}.data is missing. Dropping state.`);
            await clearActiveState();
            return;
        }
        // 2. Verify the channel still exists and the bot can join. The
        //    guild/channel caches may not be populated immediately after
        //    shard ready (Eris streams GUILD_CREATE async), so we retry a
        //    few times before giving up.
        let guild = null;
        let channel = null;
        for (let attempt = 1; attempt <= 6; attempt++) {
            guild = this.client.bot.guilds.get(guildId);
            if (guild) {
                channel = guild.channels.get(channelId);
                if (channel) break;
            }
            if (attempt === 1) this.logger.info(`tryResume: guild/channel cache not ready, waiting up to 12s for Eris GUILD_CREATE`);
            await new Promise((r) => setTimeout(r, 2000));
        }
        if (!guild) {
            this.logger.warn(`Cannot resume ${recordingId}: guild ${guildId} not in cache after 12s. Dropping state.`);
            await clearActiveState();
            return;
        }
        if (!channel) {
            this.logger.warn(`Cannot resume ${recordingId}: channel ${channelId} is gone. Dropping state.`);
            await clearActiveState();
            return;
        }
        // 3. Recreate a Recording instance and connect. We do this by going
        //    through the same path the slash command uses.
        try {
            // Try to resolve the user (the recording's "owner") from
            // guild.members; if not cached, fall back to a minimal stub.
            // We don't fail on a missing user: the recording doesn't need
            // the user object for anything except display, and the owner
            // can be reconstructed at stop() time when we know we have all
            // members.
            const memberEntry = guild.members.get(userId);
            let owner = memberEntry?.user || memberEntry || this.client.bot.users.get(userId);
            if (!owner) {
                this.logger.warn(`tryResume: user ${userId} not in members cache (${guild.members.size} loaded); using stub`);
                // Synthesize a minimal Eris-like User object so Recording
                // doesn't crash on `user.username`, `user.id`, etc.
                owner = {
                    id: userId,
                    username: 'unknown',
                    discriminator: '0',
                    globalName: 'unknown',
                    bot: false,
                    avatar: null,
                    dynamicAvatarURL: () => null,
                };
            }
            const Recording_1 = require('./recording');
            const rec = new Recording_1.default(this, channel, owner, !!state.autorecorded);
            // Preserve the original ID + start time + file location so the
            // on-disk .data file (which still has the pre-crash audio) and
            // the writer we attach below line up with the new Recording.
            rec.id = recordingId;
            rec.startedAt = new Date(startedAt);
            rec.messageChannelID = messageChannelID || null;
            rec.fileBase = fileBase;
            rec.startTime = process.hrtime();  // hrtime origin for hrtime() deltas
            this.recordings.set(guildId, rec);
            // Reconnect voice and start the writer on the existing fileBase.
            await rec.connect();
            // Restart the writer pointing at the same on-disk file (append).
            const writer_1 = require('./writer');
            rec.writer = new writer_1.default(rec, fileBase);
            rec.active = true;
            rec.started = true;
            // (re)start the realtime transcriber on the new instance.
            try {
                const { RealtimeTranscriber } = require('../realtime_transcribe');
                rec.realtimeTranscriber = new RealtimeTranscriber({
                    recording: rec,
                    channelId: messageChannelID || null,
                    bot: this.client.bot,
                });
                rec.realtimeTranscriber.start();
            } catch (e) { this.logger.error('realtime transcriber resume failed', e); }
            // Persist fresh state for THIS run.
            const { writeActiveState } = require('./recovery');
            await writeActiveState({
                recordingId, guildId, channelId, userId,
                startedAt, messageChannelID: messageChannelID || null,
                fileBase, autorecorded: !!state.autorecorded,
                resumedAt: new Date().toISOString(),
            });
            // Post a "fell at X, back at Y, continuing" message.
            const fmt = (iso) => {
                const d = new Date(iso);
                const hh = String(d.getUTCHours()).padStart(2, '0');
                const mm = String(d.getUTCMinutes()).padStart(2, '0');
                const ss = String(d.getUTCSeconds()).padStart(2, '0');
                return `${hh}:${mm}:${ss} UTC`;
            };
            if (messageChannelID) {
                try {
                    const { postDiscord } = require('../transcribe');
                    const channel_1 = guild.channels.get(messageChannelID);
                    const channelName = channel_1 ? `<#${messageChannelID}>` : `#${messageChannelID}`;
                    const elapsedMin = Math.round((Date.now() - new Date(startedAt).valueOf()) / 60000);
                    const note =
                        `🔁 **Возобновил запись** \`${recordingId.slice(0, 8)}\` в ${channelName}\n` +
                        `— упал в ${fmt(startedAt)} (без перезаписи)\n` +
                        `— переподключился в ${fmt(new Date().toISOString())} (прошло ≈ ${elapsedMin} мин)\n` +
                        `— продолжаю писать в тот же файл. Расшифровка будет по факту остановки.`;
                    await postDiscord(this.client.bot, messageChannelID, note);
                } catch (e) { this.logger.error('resume notice post failed', e); }
            }
            this.logger.warn(`Resumed recording ${recordingId} in ${channelId} (guild ${guildId})`);
        } catch (e) {
            this.logger.error(`Failed to resume recording ${recordingId}:`, e);
            // Don't drop the state immediately — manual inspection might be
            // needed. Just log loudly.
        }
    }
    unload() {
        this.unregisterAllEvents();
        this.cron.stop();
    }
    async onCron() {
        await this.cleanupStrictArtifacts(false);
        await this.processRetentionQueue();
        const now = Date.now();
        for (const [guildID, recording] of this.recordings.entries()) {
            if ((recording.state === recording_1.RecordingState.IDLE || recording.state === recording_1.RecordingState.CONNECTING) &&
                now - recording.createdAt.valueOf() > RECORDING_TTL) {
                this.logger.warn(`Recording ${recording.id} seems to be a dead recording, removing from map... (${guildID}:${recording.state}, by ${recording.user.id}, created ${recording.createdAt.toISOString()})`);
                this.recordings.delete(guildID);
            }
        }
        for (const [guildID, voiceTest] of this.voiceTests.entries()) {
            if (now - voiceTest.createdAt.valueOf() > RECORDING_TTL) {
                this.logger.warn(`Voice test seems to be a stale test, removing from map... (${guildID}:${voiceTest.state}, by ${voiceTest.user.id}, created ${voiceTest.createdAt.toISOString()})`);
                this.voiceTests.delete(guildID);
            }
        }
    }
    find(id) {
        for (const recording of this.recordings.values()) {
            if (recording.id === id)
                return recording;
        }
    }
    async pushVoiceVersions(voiceEndpoint, voiceVersion, rtcWorkerVersion) {
        const regionId = voiceEndpoint.startsWith('c-')
            ? voiceEndpoint.replace(/\d+?-[\da-f]+\.discord\.media$/, '')
            : voiceEndpoint.replace(/\d+\.discord\.media$/, '');
        this.metrics.onVoiceServerConnect(regionId);
        const existingRegion = await prisma_1.prisma.voiceRegion.findUnique({ where: { id: regionId } });
        await prisma_1.prisma.voiceRegion.upsert({
            where: { id: regionId },
            update: {},
            create: { id: regionId }
        });
        const voiceVersionSeen = await prisma_1.prisma.voiceVersion.findFirst({
            where: { version: voiceVersion }
        });
        if (!voiceVersionSeen)
            await prisma_1.prisma.voiceVersion.create({
                data: { version: voiceVersion, regionId, endpoint: voiceEndpoint }
            });
        const rtcWorkerVersionSeen = await prisma_1.prisma.rtcVersion.findFirst({
            where: { version: rtcWorkerVersion }
        });
        if (!rtcWorkerVersionSeen)
            await prisma_1.prisma.rtcVersion.create({
                data: { version: rtcWorkerVersion, regionId, endpoint: voiceEndpoint }
            });
        const lastVoiceVersion = await prisma_1.prisma.regionVoiceVersion.findUnique({
            where: { regionId }
        });
        if (!lastVoiceVersion || semver_1.default.lt(lastVoiceVersion.version, voiceVersion))
            await prisma_1.prisma.regionVoiceVersion.upsert({
                where: { regionId },
                update: {
                    version: voiceVersion,
                    endpoint: voiceEndpoint,
                    seenAt: new Date()
                },
                create: {
                    regionId,
                    version: voiceVersion,
                    endpoint: voiceEndpoint
                }
            });
        const lastRtcWorkerVersion = await prisma_1.prisma.regionRtcVersion.findUnique({
            where: { regionId }
        });
        if (!lastRtcWorkerVersion || semver_1.default.lt(lastRtcWorkerVersion.version, rtcWorkerVersion))
            await prisma_1.prisma.regionRtcVersion.upsert({
                where: { regionId },
                update: {
                    version: rtcWorkerVersion,
                    endpoint: voiceEndpoint,
                    seenAt: new Date()
                },
                create: {
                    regionId,
                    version: rtcWorkerVersion,
                    endpoint: voiceEndpoint
                }
            });
        if (!existingRegion || !voiceVersionSeen || !rtcWorkerVersionSeen) {
            const title = `New ${[
                !existingRegion ? 'Voice Region' : undefined,
                !voiceVersionSeen ? 'Voice Version' : undefined,
                !rtcWorkerVersionSeen ? 'RTC Worker Version' : undefined
            ]
                .filter((v) => !!v)
                .join(', ')}`;
            await (0, node_fetch_1.default)(`${this.client.config.craig.systemNotificationURL}?with_components=true`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    flags: slash_create_1.MessageFlags.IS_COMPONENTS_V2,
                    components: [
                        {
                            type: slash_create_1.ComponentType.CONTAINER,
                            accent_color: 5793266,
                            components: [
                                {
                                    type: slash_create_1.ComponentType.TEXT_DISPLAY,
                                    content: [
                                        `# 🔊 ${title}`,
                                        `**Region:** \`${regionId}\` ${!existingRegion ? '**🆕**' : ''}`,
                                        `**Voice Version:** ${voiceVersion} ${!voiceVersionSeen ? '**🆕**' : ''}`,
                                        `**RTC Worker Version:** ${rtcWorkerVersion} ${!rtcWorkerVersionSeen ? '**🆕**' : ''}`
                                    ].join('\n')
                                },
                                {
                                    type: slash_create_1.ComponentType.SEPARATOR
                                },
                                {
                                    type: slash_create_1.ComponentType.TEXT_DISPLAY,
                                    content: [
                                        `**Voice Server Endpoint:** \`${voiceEndpoint}\``,
                                        `**Bot**: <@${this.client.bot.user.id}> (${this.client.bot.user.id})`,
                                        `-# <t:${Math.floor(Date.now() / 1000)}:F>`
                                    ].join('\n')
                                }
                            ]
                        }
                    ]
                })
            });
        }
    }
    async checkForErroredRecordings(force = false) {
        if (this.recordingsChecked && !force)
            return;
        this.recordingsChecked = true;
        const badRecordings = (await prisma_1.prisma.recording.findMany({
            where: {
                clientId: this.client.bot.user.id,
                shardId: this.client.bot.shards.keys().next().value,
                errored: false,
                endedAt: null
            }
        })).filter((br) => !this.find(br.id));
        this.logger.info(`Found ${badRecordings.length} errored recordings.`, badRecordings.map((br) => br.id));
        if (!badRecordings.length)
            return;
        const guildIds = [...new Set(badRecordings.map((r) => r.guildId))];
        for (const guildId of guildIds) {
            const recording = this.recordings.get(guildId);
            if (recording)
                continue;
            const guild = this.client.bot.guilds.get(guildId);
            if (!guild)
                continue;
            const channel = guild.channels.get(badRecordings.find((r) => r.guildId === guildId).channelId);
            if (!channel)
                continue;
            await channel.join().catch(() => null);
            channel.leave();
        }
        const userIds = [...new Set(badRecordings.map((r) => r.userId))];
        for (const userId of userIds) {
            const user = this.client.bot.users.get(userId);
            if (!user)
                continue;
            const dmChannel = await user.getDMChannel().catch(() => null);
            if (!dmChannel)
                continue;
            await dmChannel
                .createMessage(`**⚠️ The following recordings have abruptly ended, please start a new recording from the slash command as the recording interface is no longer valid.**\n\n${badRecordings
                .filter((r) => r.userId === userId)
                .map((r) => `- \`${r.id}\` in <#${r.channelId}>`)
                .join('\n')}`)
                .catch(() => null);
        }
        for (const recording of badRecordings) {
            await prisma_1.prisma.recording.delete({ where: { id: recording.id } }).catch(() => { });
            await (0, influx_1.onRecordingEnd)(recording.userId, recording.guildId, recording.createdAt, Date.now() - recording.createdAt.valueOf(), recording.autorecorded, false, true).catch(() => { });
        }
    }
    async checkForMaintenance() {
        const maintenance = await (0, redis_1.checkMaintenance)(this.client.bot.user.id);
        if (maintenance) {
            const recordings = Array.from(this.recordings.values());
            for (const recording of recordings) {
                if (recording.state === recording_1.RecordingState.RECORDING) {
                    recording.maintenceWarned = true;
                    recording.pushToActivity('⚠️ The bot is undergoing maintenance, recording will be stopped.', false);
                    recording.stateDescription = `__The bot is undergoing maintenance.__${maintenance.message ? `\n\n${maintenance.message}` : ''}`;
                    await recording.stop().catch(() => null);
                }
            }
        }
    }
    onVoiceStateUpdate(_, member, oldState) {
        const recording = this.recordings.get(member.guild.id);
        if (!recording)
            return;
        recording.onVoiceStateUpdate(member, oldState);
    }
    async onGuildLeave(_, guild) {
        if (this.recordings.has(guild.id)) {
            const recording = this.recordings.get(guild.id);
            this.logger.warn(`Left guild ${guild.id} during a recording... (${recording.id})`);
            recording.state = recording_1.RecordingState.ERROR;
            recording.stateDescription = '⚠️ This guild went unavailable during a voice test! To prevent further errors, this voice test has ended.';
            await recording.stop(true).catch(() => { });
            await recording.updateMessage();
        }
        if (this.voiceTests.has(guild.id)) {
            const voiceTest = this.voiceTests.get(guild.id);
            this.logger.warn(`Left guild ${guild.id} during a voice test...`);
            voiceTest.state = voiceTest_1.VoiceTestState.ERROR;
            voiceTest.stateDescription = '⚠️ This guild went unavailable during a voice test! To prevent further errors, this voice test has ended.';
            await voiceTest.cancel().catch(() => { });
            await voiceTest.updateMessage();
        }
    }
    async onGuildUnavailable(_, guild) {
        this.logger.warn(`Guild ${guild.id} is now unavailable...`);
        if (this.recordings.has(guild.id)) {
            const recording = this.recordings.get(guild.id);
            this.logger.warn(`Guild ${guild.id} went unavailable during a recording... (${recording.id})`);
            recording.state = recording_1.RecordingState.ERROR;
            recording.stateDescription = '⚠️ This guild went unavailable during recording! To prevent further errors, this recording has ended.';
            await recording.stop(true).catch(() => { });
            await recording.updateMessage();
        }
        if (this.voiceTests.has(guild.id)) {
            const voiceTest = this.voiceTests.get(guild.id);
            this.logger.warn(`Left guild ${guild.id} during a voice test...`);
            voiceTest.state = voiceTest_1.VoiceTestState.ERROR;
            voiceTest.stateDescription = '⚠️ This guild went unavailable during a voice test! To prevent further errors, this voice test has ended.';
            await voiceTest.cancel().catch(() => { });
            await voiceTest.updateMessage();
        }
    }
}
exports.default = RecorderModule;
//# sourceMappingURL=index.js.map