"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
const common_tags_1 = require("common-tags");
const dexare_1 = require("dexare");
const slash_create_1 = require("slash-create");
const prisma_1 = require("../prisma");
const redis_1 = require("../redis");
const sentry_1 = require("../sentry");
const util_1 = require("../util");
const recording_1 = __importStar(require("./recorder/recording"));
const TTL = 1000 * 60 * 60;
class AutorecordModule extends dexare_1.DexareModule {
    constructor(client) {
        super(client, {
            name: 'autorecord',
            requires: ['recorder'],
            description: 'Module for handle auto recording.'
        });
        this.debounceTimeouts = new Map();
        this.autorecords = new Map();
        this.fetching = false;
        this.lastRefresh = 0;
        this.filePath = __filename;
    }
    load() {
        this.logger.info('Loaded');
        this.registerEvent('voiceChannelJoin', this.onVoiceChannelJoin.bind(this));
        this.registerEvent('voiceChannelLeave', this.onVoiceChannelLeave.bind(this));
        this.registerEvent('voiceChannelSwitch', this.onVoiceChannelSwitch.bind(this));
    }
    unload() {
        this.unregisterAllEvents();
    }
    get recorder() {
        return this.client.modules.get('recorder');
    }
    get entitlements() {
        return this.client.modules.get('entitlements');
    }
    get emojis() {
        return this.recorder.client.modules.get('slash').emojis;
    }
    async fetchAll() {
        if (this.fetching)
            return;
        this.fetching = true;
        const autorecords = (await prisma_1.prisma.autoRecord.findMany({
            where: {
                clientId: this.client.bot.user.id
            }
        })).filter((autorecord) => this.client.bot.guilds.has(autorecord.guildId));
        this.logger.debug(`Fetched ${autorecords.length} autorecordings.`);
        Array.from(this.autorecords.keys()).forEach((channelId) => {
            if (!autorecords.find((autorecord) => autorecord.channelId === channelId))
                this.autorecords.delete(channelId);
        });
        autorecords.forEach((autorecord) => this.autorecords.set(autorecord.channelId, autorecord));
        this.lastRefresh = Date.now();
        this.fetching = false;
    }
    async upsert(data) {
        const autoRecording = await prisma_1.prisma.autoRecord.findFirst({
            where: { guildId: data.guildId, clientId: this.client.bot.user.id, channelId: data.channelId }
        });
        let newAutoRecording = null;
        if (autoRecording)
            newAutoRecording = await prisma_1.prisma.autoRecord.update({
                where: { id: autoRecording.id },
                data: {
                    userId: data.userId,
                    minimum: data.minimum,
                    triggerUsers: data.triggerUsers,
                    triggerRoles: data.triggerRoles,
                    postChannelId: data.postChannelId || null
                }
            });
        else
            newAutoRecording = await prisma_1.prisma.autoRecord.create({
                data: {
                    clientId: this.client.bot.user.id,
                    guildId: data.guildId,
                    channelId: data.channelId,
                    userId: data.userId,
                    postChannelId: data.postChannelId || null,
                    minimum: data.minimum,
                    triggerUsers: data.triggerUsers,
                    triggerRoles: data.triggerRoles
                }
            });
        if (newAutoRecording)
            this.autorecords.set(newAutoRecording.channelId, newAutoRecording);
    }
    async delete(autoRecording) {
        await prisma_1.prisma.autoRecord.delete({
            where: { id: autoRecording.id }
        });
        this.autorecords.delete(autoRecording.channelId);
    }
    async find(channelId) {
        if (Date.now() - this.lastRefresh > TTL)
            await this.fetchAll();
        return this.autorecords.get(channelId);
    }
    async checkAutorecord(channelId, guildId) {
        const recording = this.recorder.recordings.get(guildId);
        if (recording && (!recording.autorecorded || recording.channel.id !== channelId))
            return;
        const autoRecording = await this.find(channelId);
        if (!autoRecording)
            return;
        const guild = this.client.bot.guilds.get(guildId);
        if (!guild)
            return;
        const channel = guild.channels.get(channelId);
        if (!channel)
            return;
        const memberCount = channel.voiceMembers.filter((m) => !m.bot).length;
        let shouldRecord = autoRecording.minimum === 0 ? false : memberCount >= autoRecording.minimum;
        if (!shouldRecord &&
            autoRecording.triggerUsers.length > 0 &&
            channel.voiceMembers.some((member) => !member.bot && autoRecording.triggerUsers.includes(member.id)))
            shouldRecord = true;
        if (!shouldRecord &&
            autoRecording.triggerRoles.length > 0 &&
            channel.voiceMembers.some((member) => !member.bot && autoRecording.triggerRoles.some((r) => r !== guildId && member.roles.includes(r))))
            shouldRecord = true;
        if (!shouldRecord && recording) {
            this.logger.info(`Stopping autorecord for ${channelId} in ${autoRecording.userId} (${autoRecording.id})...`, false);
            recording.pushToActivity('Autorecord stopped due to lack of users.');
            await recording.stop();
            return;
        }
        if (shouldRecord && !recording) {
            const userData = await prisma_1.prisma.user.findFirst({ where: { id: autoRecording.userId } });
            const blessing = await prisma_1.prisma.blessing.findFirst({ where: { guildId: guildId } });
            const blessingUser = blessing ? await prisma_1.prisma.user.findFirst({ where: { id: blessing.userId } }) : null;
            const parsedRewards = (0, util_1.parseRewards)(this.recorder.client.config, userData?.rewardTier ?? 0, blessingUser?.rewardTier ?? 0);
            // PATCHED: skip reward tier check for self-hosted DAVE test
            // if (!parsedRewards.rewards.features.includes('auto'))
            //     return void (await this.delete(autoRecording));
            const maintenence = await (0, redis_1.checkMaintenance)(this.client.bot.user.id);
            if (maintenence)
                return;
            this.logger.info(`Starting to autorecord ${channelId} in ${autoRecording.userId} (${autoRecording.id})...`);
            if (!channel.permissionsOf(this.client.bot.user.id).has('voiceConnect'))
                return void this.logger.debug(`Could not connect to ${channelId}: Missing voice connect permissions`);
            if (!guild.permissionsOf(this.client.bot.user.id).has('changeNickname'))
                return void this.logger.debug(`Could not connect to ${channelId}: Missing nickname permissions`);
            const member = guild.members.get(autoRecording.userId) || (await guild.fetchMembers({ userIDs: [autoRecording.userId] }))[0];
            if (!member)
                return void (await this.delete(autoRecording));
            // PATCHED: skip recordHours check for self-hosted DAVE test
            // if (parsedRewards.rewards.recordHours <= 0)
            //     return void (await this.delete(autoRecording));
            const guildCooldown = await (0, redis_1.processCooldown)(`join:guild:${guildId}`, 30, 2);
            if (guildCooldown !== true)
                return;
            const selfUser = await (0, util_1.getSelfMember)(guild, this.client.bot);
            const recNick = (0, util_1.cutoffText)(`![RECORDING] ${selfUser ? selfUser.nick ?? selfUser.username : this.client.bot.user.username}`, 32);
            if (selfUser && (!selfUser.nick || !selfUser.nick.includes('[RECORDING]')))
                try {
                    await this.client.bot.editGuildMember(guildId, '@me', { nick: recNick }, 'Setting recording status');
                }
                catch (e) {
                    return void this.logger.warn(`Could not connect to ${channelId} while autorecording: An error occurred while changing my nickname`, e);
                }
            const recording = new recording_1.default(this.recorder, channel, member.user, true);
            this.recorder.recordings.set(guildId, recording);
            if (autoRecording.postChannelId) {
                const postChannel = guild.channels.get(autoRecording.postChannelId);
                if (postChannel &&
                    channel.permissionsOf(this.client.bot.user.id).has('sendMessages') &&
                    channel.permissionsOf(this.client.bot.user.id).has('embedLinks')) {
                    const message = await this.client.bot.createMessage(postChannel.id, recording.messageContent()).catch(() => null);
                    if (message) {
                        recording.messageID = message.id;
                        recording.messageChannelID = message.channel.id;
                    }
                }
            }
            const error = await recording
                .start(parsedRewards, userData?.webapp ?? false)
                .then(() => (recording.state === recording_1.RecordingState.ERROR ? recording.stateDescription || 'Unknown error' : false))
                .catch((e) => e);
            if (error !== false) {
                this.client.commands.logger.error(`Failed to start auto-recording ${recording.id} (${guild.name}, ${guild.id}) (${member.username}#${member.discriminator}, ${member.id})`, error);
                (0, sentry_1.reportAutorecordingError)(member, guildId, channelId, error, recording);
                if (recording.state !== recording_1.RecordingState.ERROR) {
                    recording.state = recording_1.RecordingState.ERROR;
                    await recording.stop(true).catch(() => { });
                }
                if (recording.messageID && recording.messageChannelID)
                    await this.client.bot
                        .editMessage(recording.messageChannelID, recording.messageID, {
                        embeds: [
                            {
                                color: 0xe74c3c,
                                title: 'An error occurred.',
                                description: (0, common_tags_1.stripIndents) `
                    An error occurred while trying to start the recording. Try again in a few minutes.
                    If this problem persists, please join the support server with the button below.

                    **Recording ID:** \`${recording.id}\`
                  `
                            }
                        ],
                        components: [
                            {
                                type: slash_create_1.ComponentType.ACTION_ROW,
                                components: [
                                    {
                                        type: slash_create_1.ComponentType.BUTTON,
                                        style: slash_create_1.ButtonStyle.LINK,
                                        label: 'Support Server',
                                        url: 'https://discord.gg/craig'
                                    }
                                ]
                            }
                        ]
                    })
                        .catch(() => { });
                return;
            }
            const dmChannel = await member.user.getDMChannel().catch(() => null);
            if (dmChannel)
                await dmChannel.createMessage((0, util_1.makeDownloadMessage)(recording, parsedRewards, this.client.config, this.emojis)).catch(() => null);
        }
    }
    async debounceCheck(channelId, guildId) {
        if (this.debounceTimeouts.has(channelId)) {
            clearTimeout(this.debounceTimeouts.get(channelId));
            this.debounceTimeouts.delete(channelId);
        }
        this.debounceTimeouts.set(channelId, setTimeout(async () => {
            await this.checkAutorecord(channelId, guildId);
            this.debounceTimeouts.delete(channelId);
        }, 2000));
    }
    onVoiceChannelJoin(_, member, newChannel) {
        if (member.bot)
            return;
        this.debounceCheck(newChannel.id, member.guild.id);
    }
    onVoiceChannelLeave(_, member, oldChannel) {
        if (member.bot)
            return;
        this.debounceCheck(oldChannel.id, member.guild.id);
    }
    onVoiceChannelSwitch(_, member, newChannel, oldChannel) {
        if (member.bot)
            return;
        this.debounceCheck(newChannel.id, member.guild.id);
        this.debounceCheck(oldChannel.id, member.guild.id);
    }
}
exports.default = AutorecordModule;
//# sourceMappingURL=autorecord.js.map