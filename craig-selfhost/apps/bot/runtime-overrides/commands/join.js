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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const common_tags_1 = require("common-tags");
const slash_create_1 = require("slash-create");
const recording_1 = __importStar(require("../modules/recorder/recording"));
const redis_1 = require("../redis");
const sentry_1 = require("../sentry");
const slashCommand_1 = __importDefault(require("../slashCommand"));
const util_1 = require("../util");
class Join extends slashCommand_1.default {
    constructor(creator) {
        super(creator, {
            name: 'join',
            description: 'Start recording in a channel.',
            dmPermission: false,
            options: [
                {
                    type: slash_create_1.CommandOptionType.CHANNEL,
                    name: 'channel',
                    description: 'The channel to record in.',
                    channel_types: [2, 13]
                }
            ]
        });
        this.filePath = __filename;
    }
    async reportError(ctx, error, recording) {
        (0, sentry_1.reportRecordingError)(ctx, error, recording);
        const errorMessage = {
            embeds: [
                {
                    color: 0xe74c3c,
                    title: 'An error occurred.',
                    description: (0, common_tags_1.stripIndents) `
            An error occurred while trying to start the recording. Try again in a few minutes.
            If this problem persists, please join the support server by clicking button below.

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
                            url: 'https://discord.com/invite/PEc4QBE45f'
                        }
                    ]
                }
            ]
        };
        recording.state = recording_1.RecordingState.ERROR;
        await recording.stop(true).catch(() => { });
        await ctx
            .editOriginal(errorMessage)
            .catch(() => ctx.send({ ...errorMessage, ephemeral: true }))
            .catch(() => { });
    }
    async run(ctx) {
        // Note: preRun() in slashCommand.js handles ctx.defer() for all
        // Craig slash commands, so the interaction is ACKed before any
        // Prisma/Redis/REST work below. PreRun runs automatically before
        // run() per the slash-create contract.
        if (!ctx.guildID)
            return 'This command can only be used in a guild.';
        const guild = this.client.bot.guilds.get(ctx.guildID);
        if (!guild)
            return {
                content: 'This server is currently unavailable to me, try re-inviting this bot. If the issue persists, join the support server.',
                ephemeral: true,
                components: [
                    {
                        type: slash_create_1.ComponentType.ACTION_ROW,
                        components: [
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'Join Support Server',
                                url: 'https://discord.gg/craig'
                            }
                        ]
                    }
                ]
            };
        if (await (0, util_1.checkBan)(ctx.user.id))
            return {
                content: 'You are not allowed to use the bot at this time.',
                ephemeral: true
            };
        if (this.recorder.voiceTests.has(ctx.guildID))
            return {
                content: 'You must finish the voice test before starting a recording.',
                ephemeral: true
            };
        const userCooldown = await (0, redis_1.processCooldown)(`command:${ctx.user.id}:${this.client?.bot?.user?.id}`, 5, 3);
        if (userCooldown !== true) {
            this.client.commands.logger.warn(`${ctx.user.username}#${ctx.user.discriminator} (${ctx.user.id}) tried to use the join command, but was ratelimited.`);
            return {
                content: 'You are running commands too often! Try again in a few seconds.',
                ephemeral: true
            };
        }
        const guildData = await this.prisma.guild.findFirst({ where: { id: ctx.guildID } });
        const hasPermission = (0, util_1.checkRecordingPermission)(ctx.member, guildData);
        if (!hasPermission)
            return {
                content: 'You need the `Manage Server` permission or have an access role to manage recordings.',
                components: [
                    {
                        type: slash_create_1.ComponentType.ACTION_ROW,
                        components: [
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'How do I fix this?',
                                url: 'https://craig.chat/docs/#setting-up-access-roles'
                            }
                        ]
                    }
                ],
                ephemeral: true
            };
        const member = guild.members.get(ctx.user.id) || (await guild.fetchMembers({ userIDs: [ctx.user.id] }))[0];
        if (this.recorder.recordings.has(ctx.guildID)) {
            const recording = this.recorder.recordings.get(ctx.guildID);
            if (recording.messageID && recording.messageChannelID) {
                const message = await this.client.bot.getMessage(recording.messageChannelID, recording.messageID).catch(() => null);
                if (message)
                    return {
                        content: 'Already recording in this guild.',
                        ephemeral: true,
                        components: [
                            {
                                type: slash_create_1.ComponentType.ACTION_ROW,
                                components: [
                                    {
                                        type: slash_create_1.ComponentType.BUTTON,
                                        style: slash_create_1.ButtonStyle.LINK,
                                        label: 'Jump to recording panel',
                                        url: `https://discordapp.com/channels/${ctx.guildID}/${recording.messageChannelID}/${recording.messageID}`,
                                        emoji: this.emojis.getPartial('jump')
                                    }
                                ]
                            }
                        ]
                    };
            }
            if (ctx.appPermissions && !ctx.appPermissions.has('EMBED_LINKS'))
                return {
                    content: `I need the \`Embed Links\` permission to be able to display my recording panel.`,
                    ephemeral: true
                };
            if (ctx.appPermissions && !ctx.appPermissions.has('VIEW_CHANNEL'))
                return {
                    content: `I need the \`View Channel\` permission in <#${ctx.channelID}> to be able to display my recording panel.`,
                    ephemeral: true
                };
            await ctx.send(recording.messageContent());
            const { id: messageID } = await ctx.fetch();
            recording.messageID = messageID;
            recording.messageChannelID = ctx.channelID;
            return;
        }
        let channel = guild.channels.get(ctx.options.channel);
        if (!channel && member?.voiceState?.channelID)
            channel = guild.channels.get(member.voiceState.channelID);
        else if (!channel)
            return {
                content: 'Please specify a channel to record in, or join a channel.',
                ephemeral: true
            };
        if (channel.type !== 2 && channel.type !== 13)
            return {
                content: 'That channel is not a voice channel.',
                ephemeral: true
            };
        if (!channel.permissionsOf(this.client.bot.user.id).has('voiceConnect'))
            return {
                content: `I do not have permission to connect to <#${channel.id}>.`,
                ephemeral: true
            };
        const nicknamePermission = ctx.appPermissions
            ? ctx.appPermissions.has('CHANGE_NICKNAME')
            : guild.permissionsOf(this.client.bot.user.id).has('changeNickname');
        if (!nicknamePermission)
            return {
                content: 'I do not have permission to change my nickname. I will not record without this permission.',
                ephemeral: true
            };
        if (ctx.appPermissions && !ctx.appPermissions.has('EMBED_LINKS'))
            return {
                content: `I need the \`Embed Links\` permission to be able to display my recording panel.`,
                ephemeral: true
            };
        if (ctx.appPermissions && !ctx.appPermissions.has('VIEW_CHANNEL'))
            return {
                content: `I need the \`View Channel\` permission in <#${ctx.channelID}> to be able to display my recording panel.`,
                ephemeral: true
            };
        const isElevated = this.client.config.elevated
            ? Array.isArray(this.client.config.elevated)
                ? this.client.config.elevated.includes(ctx.user.id)
                : this.client.config.elevated === ctx.user.id
            : false;
        if (!isElevated) {
            const maintenence = await (0, redis_1.checkMaintenance)(this.client.bot.user.id);
            if (maintenence)
                return {
                    content: `⚠️ __The bot is currently undergoing maintenance. Please try again later.__\n\n${maintenence.message}`,
                    ephemeral: true,
                    components: [
                        {
                            type: slash_create_1.ComponentType.ACTION_ROW,
                            components: [
                                {
                                    type: slash_create_1.ComponentType.BUTTON,
                                    style: slash_create_1.ButtonStyle.LINK,
                                    label: 'Join Support Server',
                                    url: 'https://discord.gg/craig'
                                }
                            ]
                        }
                    ]
                };
        }
        const guildCooldown = await (0, redis_1.processCooldown)(`join:guild:${ctx.guildID}:${this.client?.bot?.user?.id}`, 30, 2);
        if (guildCooldown !== true) {
            this.client.commands.logger.warn(`${ctx.user.username}#${ctx.user.discriminator} (${ctx.user.id}) tried to use the join command, but was server-ratelimited. (${ctx.guildID})`);
            return {
                content: 'This server is recording too often! Try again in a few seconds.',
                ephemeral: true
            };
        }
        const userData = await this.entitlements.getCurrentUser(ctx);
        const blessing = await this.prisma.blessing.findFirst({ where: { guildId: guild.id } });
        const blessingUser = blessing ? await this.prisma.user.findFirst({ where: { id: blessing.userId } }) : null;
        const parsedRewards = (0, util_1.parseRewards)(this.recorder.client.config, userData?.rewardTier ?? 0, blessingUser?.rewardTier ?? 0);
        if (parsedRewards.rewards.recordHours <= 0)
            return {
                content: (0, util_1.stripIndentsAndLines) `
          Sorry, but this bot is only for patrons. Please use Craig.
          If you have recently became a patron, login to the [dashboard](https://my.craig.chat/).
          Your benefits may take up to an hour to become active.
        `,
                components: [
                    {
                        type: slash_create_1.ComponentType.ACTION_ROW,
                        components: [
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'craig.chat',
                                url: 'https://craig.chat/'
                            },
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'Patreon',
                                url: 'https://patreon.com/CraigRec'
                            }
                        ]
                    }
                ],
                ephemeral: true
            };
        const dmChannel = await member.user.getDMChannel().catch(() => null);
        if (!dmChannel) {
            return {
                content: "I can't DM you, so I can't record. I need to be able to DM you to send you the download link.",
                ephemeral: true
            };
        }
        const selfUser = await (0, util_1.getSelfMember)(guild, this.client.bot);
        const recNick = (0, util_1.cutoffText)(`![RECORDING] ${selfUser ? selfUser.nick ?? selfUser.username : this.client.bot.user.username}`, 32);
        await ctx.defer();
        let nickChanged = false;
        if (selfUser && (!selfUser.nick || !selfUser.nick.includes('[RECORDING]')))
            try {
                const nickWarnTimeout = setTimeout(() => {
                    if (!nickChanged)
                        ctx.editOriginal((0, common_tags_1.oneLine) `
              It's taking a while for me to change my nickname to indicate that I'm recording.
              I cannot start recording until I've changed my nickname. Please be patient.
            `);
                }, 3000);
                await this.client.bot.editGuildMember(ctx.guildID, '@me', { nick: recNick }, 'Setting recording status');
                nickChanged = true;
                clearTimeout(nickWarnTimeout);
            }
            catch (e) {
                nickChanged = true;
                this.client.commands.logger.warn(`Failed to change nickname for ${ctx.user.username}#${ctx.user.discriminator} (${ctx.user.id}) to record`, e);
                return `An error occurred while changing my nickname: ${e}`;
            }
        const recording = new recording_1.default(this.recorder, channel, member.user);
        this.recorder.recordings.set(ctx.guildID, recording);
        const { messageID, err } = await ctx
            .editOriginal(recording.messageContent())
            .then((m) => ({ err: null, messageID: m.id }))
            .catch((e) => ({ err: e, messageID: null }));
        if (err) {
            this.client.commands.logger.error(`Failed to edit message while starting recording ${recording.id} (${guild.name}, ${guild.id}) (${ctx.user.username}#${ctx.user.discriminator}, ${ctx.user.id})`, err);
            await this.reportError(ctx, err, recording).catch(() => { });
            return;
        }
        recording.messageID = messageID;
        recording.messageChannelID = ctx.channelID;
        const error = await recording
            .start(parsedRewards, userData?.webapp ?? false)
            .then(() => false)
            .catch((e) => e);
        if (error !== false) {
            this.client.commands.logger.error(`Failed to start recording ${recording.id} (${guild.name}, ${guild.id}) (${ctx.user.username}#${ctx.user.discriminator}, ${ctx.user.id})`, error);
            await this.reportError(ctx, err, recording).catch(() => { });
            return;
        }
        const dmMessage = await dmChannel.createMessage((0, util_1.makeDownloadMessage)(recording, parsedRewards, this.client.config, this.emojis)).catch(() => null);
        if (dmMessage)
            await ctx.sendFollowUp({
                content: `Started recording in <#${channel.id}>.`,
                ephemeral: true,
                components: [
                    {
                        type: slash_create_1.ComponentType.ACTION_ROW,
                        components: [
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'Jump to DM',
                                url: `https://discord.com/channels/@me/${dmChannel.id}/${dmMessage.id}`,
                                emoji: this.emojis.getPartial('jump') || undefined
                            }
                        ]
                    }
                ]
            });
        else
            await ctx.sendFollowUp({
                content: (0, util_1.stripIndentsAndLines) `
          Started recording in <#${channel.id}>.
          I was unable to send you a DM with the download link. I need to be able to DM you to send you the download link in the future.

          **Recording ID:** \`${recording.id}\`
          **Delete key:** ||\`${recording.deleteKey}\`|| (click to show)
          ${recording.webapp
                    ? `**Webapp URL:** ${this.client.config.craig.webapp.connectUrl.replace('{id}', recording.id).replace('{key}', recording.ennuiKey)}`
                    : ''}

          To bring up the recording link again, use the \`/recordings\` command.
        `,
                ephemeral: true,
                components: [
                    {
                        type: slash_create_1.ComponentType.ACTION_ROW,
                        components: [
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'Download',
                                url: `https://${this.client.config.craig.downloadDomain}/rec/${recording.id}?key=${recording.accessKey}`,
                                emoji: this.emojis.getPartial('download') || undefined
                            },
                            {
                                type: slash_create_1.ComponentType.BUTTON,
                                style: slash_create_1.ButtonStyle.LINK,
                                label: 'Delete recording',
                                url: `https://${this.client.config.craig.downloadDomain}/rec/${recording.id}?key=${recording.accessKey}&delete=${recording.deleteKey}`,
                                emoji: this.emojis.getPartial('delete') || undefined
                            }
                        ]
                    }
                ]
            });
    }
}
exports.default = Join;
//# sourceMappingURL=join.js.map