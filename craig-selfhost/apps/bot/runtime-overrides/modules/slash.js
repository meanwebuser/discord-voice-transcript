"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const emoji_sync_1 = require("@snazzah/emoji-sync");
const dexare_1 = require("dexare");
const node_path_1 = __importDefault(require("node:path"));
const slash_create_1 = require("slash-create");
const influx_1 = require("../influx");
const prisma_1 = require("../prisma");
const privacy_1 = require("../privacy");
const sentry_1 = require("../sentry");
const util_1 = require("../util");
const recording_1 = require("./recorder/recording");
class SlashModule extends dexare_1.DexareModule {
    constructor(client) {
        super(client, {
            name: 'slash',
            description: 'Slash command handler'
        });
        this.creator = new slash_create_1.SlashCreator({
            ...(this.client.config.slash?.creator ?? {}),
            token: this.client.config.token,
            applicationID: this.client.config.applicationID,
            client
        });
        this.emojis = new emoji_sync_1.EmojiManager({
            token: this.client.config.token,
            applicationId: this.client.config.applicationID
        });
        this.filePath = __filename;
    }
    async load() {
        await this.creator
            .withServer(new slash_create_1.GatewayServer((handler) => this.registerEvent('rawWS', (_, event) => {
            if (event.t === 'INTERACTION_CREATE')
                handler(event.d);
        })))
            .registerCommandsIn(node_path_1.default.join(__dirname, '../commands'));
        this.creator.on('warn', (message) => this.logger.warn(message));
        this.creator.on('error', (error) => this.logger.error(error.stack || error.toString()));
        this.creator.on('commandRun', (command, _, ctx) => {
            (0, influx_1.onCommandRun)(ctx.user.id, command.commandName, ctx.guildID);
            this.logger.info(`${ctx.user.username}#${ctx.user.discriminator} (${ctx.user.id}) ran command ${command.commandName}`);
        });
        this.creator.on('commandError', (command, error, ctx) => {
            (0, sentry_1.reportErrorFromCommand)(ctx, error, command.commandName, 'command');
            this.logger.error(`Command ${command.commandName} errored:`, error.stack || error.toString());
        });
        this.creator.on('componentInteraction', async (ctx) => {
            if (ctx.customID.startsWith('rec:'))
                await this.handleRecordingInteraction(ctx);
            else if (ctx.customID.startsWith('voicetest:'))
                await this.handleVoiceTestInteraction(ctx);
            else if (ctx.customID.startsWith('user:'))
                await this.handleUserInteraction(ctx);
            else if (ctx.customID.startsWith('privacy:'))
                await this.handlePrivacyInteraction(ctx);
        });
        if (process.env.EMOJI_SYNC_DATA) {
            this.emojis.loadFromDiscord(JSON.parse(process.env.EMOJI_SYNC_DATA));
            this.logger.info('Loaded emojis from shard manager');
        }
        else {
            await this.emojis.loadFromFolder(node_path_1.default.join(__dirname, '../../emojis'));
            this.logger.info('Loaded local emojis; remote emoji sync disabled during startup');
        }
        this.emojis.on('warn', (message) => this.logger.warn('[emoji] ' + message));
        this.emojis.on('error', (error) => this.logger.error('[emoji] ' + (error.stack || error.toString())));
    }
    get recorder() {
        return this.client.modules.get('recorder');
    }
    unload() {
        this.unregisterAllEvents();
    }
    get config() {
        return this.client.config.slash;
    }
    async handleRecordingInteraction(ctx) {
        const [, recordingID, action] = ctx.customID.split(':');
        const recording = this.recorder.find(recordingID);
        if (!recording) {
            await ctx.editParent({ components: (0, util_1.disableComponents)(ctx.message.components) });
            return ctx.send({
                content: 'That recording was not found or may have already ended.',
                ephemeral: true
            });
        }
        if (recording.channel.guild.id !== ctx.guildID)
            return;
        const hasPermission = (0, util_1.checkRecordingPermission)(ctx.member, await prisma_1.prisma.guild.findFirst({ where: { id: ctx.guildID } }));
        const personalPrivacyAction = action.startsWith('privacy-');
        if (!hasPermission && action !== 'e2ee' && action !== 'verificationcode' && !personalPrivacyAction)
            return ctx.send({
                content: 'You need the `Manage Server` permission or have an access role to manage recordings.',
                ephemeral: true
            });
        if (action === 'privacy-recording-off') {
            await (0, privacy_1.setUserPrivacy)(ctx.guildID, ctx.user.id, { recordingEnabled: false, transcriptionEnabled: false });
            recording.realtimeTranscriber?.discardUser?.(ctx.user.id);
            await ctx.send({ content: 'Your voice will no longer be recorded in this session or future sessions on this server.', ephemeral: true });
        }
        else if (action === 'privacy-transcription-off') {
            await (0, privacy_1.setUserPrivacy)(ctx.guildID, ctx.user.id, { transcriptionEnabled: false });
            recording.realtimeTranscriber?.discardUser?.(ctx.user.id);
            await ctx.send({ content: 'Your future voice fragments will not be sent for transcription on this server.', ephemeral: true });
        }
        else if (action === 'privacy-panel') {
            const canManageGuild = Boolean(ctx.member?.permissions.has('MANAGE_GUILD'));
            const panel = await (0, privacy_1.buildPrivacyPanel)(ctx.guildID, ctx.user.id, canManageGuild);
            await ctx.send({ ...panel, ephemeral: true });
        }
        else if (action === 'stop') {
            await recording.stop(false, ctx.user.id);
            await ctx.acknowledge();
        }
        else if (action === 'note') {
            await ctx.sendModal({
                title: 'Add a note to this recording',
                components: [
                    {
                        type: slash_create_1.ComponentType.ACTION_ROW,
                        components: [
                            {
                                type: slash_create_1.ComponentType.TEXT_INPUT,
                                label: 'Note',
                                style: slash_create_1.TextInputStyle.PARAGRAPH,
                                custom_id: 'note',
                                placeholder: 'Chapter 1, Part 1, etc.'
                            }
                        ]
                    }
                ]
            }, (modalCtx) => {
                if (recording.state === recording_1.RecordingState.ENDED || recording.state === recording_1.RecordingState.ERROR)
                    return modalCtx.send({
                        content: 'That recording was not found or may have already ended.',
                        ephemeral: true
                    });
                try {
                    recording.note(modalCtx.values.note || '');
                    recording.pushToActivity(`${ctx.user.mention} added a note.${modalCtx.values.note ? ` - ${(0, util_1.cutoffText)(modalCtx.values.note.replace(/\n/g, ' '), 100)}` : ''}`);
                    return modalCtx.send({
                        content: 'Added the note to the recording!',
                        ephemeral: true
                    });
                }
                catch (e) {
                    recording.recorder.logger.error(`Error adding note to recording ${recordingID}:`, e);
                    return modalCtx.send({
                        content: 'An error occurred while adding the note.',
                        ephemeral: true
                    });
                }
            });
        }
        else if (action === 'e2ee') {
            const inCall = recording.channel.voiceMembers.has(ctx.user.id);
            const vpc = recording.connection?.voicePrivacyCode;
            await ctx.send({
                flags: slash_create_1.MessageFlags.IS_COMPONENTS_V2 + slash_create_1.MessageFlags.EPHEMERAL,
                components: [
                    {
                        type: slash_create_1.ComponentType.TEXT_DISPLAY,
                        content: `This voice call is ${this.emojis.getMarkdown('e2ee')} **end-to-end encrypted**, [Learn more here](https://support.discord.com/hc/en-us/articles/25968222946071-End-to-End-Encryption-for-Audio-and-Video).`
                    },
                    {
                        type: slash_create_1.ComponentType.SEPARATOR
                    },
                    ...(inCall
                        ? [
                            {
                                type: slash_create_1.ComponentType.TEXT_DISPLAY,
                                content: `### Voice Privacy Code\nSince <t:${Math.floor(Date.now() / 1000)}:R>\n${vpc ? (0, util_1.formatVoiceCode)(vpc) : 'Unknown (might be transitioning the call, try again later)'}\n-# A new code is generated when people join or leave this call.\n`
                            },
                            {
                                type: slash_create_1.ComponentType.ACTION_ROW,
                                components: [
                                    {
                                        type: slash_create_1.ComponentType.BUTTON,
                                        style: slash_create_1.ButtonStyle.SECONDARY,
                                        label: 'View Verification Code',
                                        custom_id: `rec:${recording.id}:verificationcode`
                                    }
                                ]
                            }
                        ]
                        : [
                            {
                                type: slash_create_1.ComponentType.TEXT_DISPLAY,
                                content: "-# You aren't in this voice channel right now to be able to view the privacy code."
                            }
                        ])
                ]
            });
        }
        else if (action === 'verificationcode') {
            if (!recording.channel.voiceMembers.has(ctx.user.id))
                await ctx.send({
                    content: "You aren't in this channel.",
                    ephemeral: true
                });
            else {
                try {
                    const verificationCode = await recording.connection?.daveSession?.getVerificationCode(ctx.user.id);
                    await ctx.send({
                        content: `### Verification Code\nSince <t:${Math.floor(Date.now() / 1000)}:R>\n${(0, util_1.formatVoiceCode)(verificationCode, 3)}`,
                        ephemeral: true
                    });
                }
                catch {
                    await ctx.send({
                        content: 'An error occurred when trying to get the verification code, try again later.',
                        ephemeral: true
                    });
                }
            }
        }
    }
    async handleVoiceTestInteraction(ctx) {
        const [, action] = ctx.customID.split(':');
        const voiceTest = this.recorder.voiceTests.get(ctx.guildID);
        if (!voiceTest) {
            await ctx.editParent({ components: (0, util_1.disableComponents)(ctx.message.components) });
            return ctx.send({
                content: 'That voice test was not found or may have already ended.',
                ephemeral: true
            });
        }
        const hasPermission = (0, util_1.checkRecordingPermission)(ctx.member, await prisma_1.prisma.guild.findFirst({ where: { id: ctx.guildID } }));
        if (!hasPermission)
            return ctx.send({
                content: 'You need the `Manage Server` permission or have an access role to manage voice tests.',
                ephemeral: true
            });
        if (action === 'stop') {
            await voiceTest.stopRecording();
            await ctx.acknowledge();
        }
        else if (action === 'cancel') {
            await voiceTest.cancel();
            await ctx.acknowledge();
        }
    }
    async handlePrivacyInteraction(ctx) {
        if (!ctx.guildID)
            return;
        if (ctx.message.interaction?.user.id !== ctx.user.id)
            return ctx.send({ content: 'Open your own `/privacy` panel to change these settings.', ephemeral: true });
        const [, scope, action] = ctx.customID.split(':');
        const canManageGuild = Boolean(ctx.member?.permissions.has('MANAGE_GUILD'));
        if (scope === 'guild') {
            if (!canManageGuild)
                return ctx.send({ content: 'You need the `Manage Server` permission to change the server preset.', ephemeral: true });
            await (0, privacy_1.setGuildPrivacyPreset)(ctx.guildID, action);
        }
        else if (scope === 'me') {
            const [guild, user] = await Promise.all([(0, privacy_1.getGuildPrivacy)(ctx.guildID), (0, privacy_1.getUserPrivacy)(ctx.guildID, ctx.user.id)]);
            if (action === 'recording')
                await (0, privacy_1.setUserPrivacy)(ctx.guildID, ctx.user.id, { recordingEnabled: !(0, privacy_1.effectiveRecordingEnabled)(guild, user) });
            else if (action === 'transcription' && !(0, privacy_1.isTranscriptionConfigured)())
                return ctx.send({ content: 'Transcription is not configured on this Craig instance. The operator must set CRAIG_TRANSCRIBE_ENABLED=1 and WHISPER_BASE_URL, then restart Craig.', ephemeral: true });
            else if (action === 'transcription')
                await (0, privacy_1.setUserPrivacy)(ctx.guildID, ctx.user.id, { transcriptionEnabled: !(0, privacy_1.effectiveTranscriptionEnabled)(guild, user) });
            else if (action === 'identity')
                await (0, privacy_1.setUserPrivacy)(ctx.guildID, ctx.user.id, { identityVisible: !(0, privacy_1.effectiveIdentityVisible)(guild, user) });
            else if (action === 'reset')
                await (0, privacy_1.resetUserPrivacy)(ctx.guildID, ctx.user.id);
        }
        const panel = await (0, privacy_1.buildPrivacyPanel)(ctx.guildID, ctx.user.id, canManageGuild);
        await ctx.editParent({ content: panel.content });
    }
    async handleUserInteraction(ctx) {
        const [, action, ...args] = ctx.customID.split(':');
        if (ctx.message.interaction.user.id !== ctx.user.id)
            return ctx.send({
                content: 'Only the person who executed this command can use this button.',
                ephemeral: true
            });
        switch (action) {
            case 'bless': {
                const [guildID] = args;
                try {
                    await ctx.editParent({ components: [] });
                    await ctx.send(await (0, util_1.blessServer)(ctx.user.id, guildID, this.emojis));
                }
                catch (e) {
                    this.logger.error(`Error blessing server ${guildID}:`, e);
                    await ctx.send({
                        content: 'An error occurred while blessing the server.',
                        ephemeral: true
                    });
                }
                return;
            }
            case 'unbless': {
                const [guildID] = args;
                try {
                    await ctx.editParent({ components: [] });
                    await ctx.send(await (0, util_1.unblessServer)(ctx.user.id, guildID));
                }
                catch (e) {
                    this.logger.error(`Error unblessing server ${guildID}:`, e);
                    await ctx.send({
                        content: 'An error occurred while removing the blessing from the server.',
                        ephemeral: true
                    });
                }
                return;
            }
            case 'recordings': {
                const [page] = args;
                try {
                    await ctx.editParent(await (0, util_1.paginateRecordings)(this.client, ctx.user.id, parseInt(page)));
                }
                catch (e) {
                    this.logger.error(`Error paginating recordings for user ${ctx.user.id}:`, e);
                    await ctx.send({
                        content: 'An error occurred while using this interaction.',
                        ephemeral: true
                    });
                }
                return;
            }
        }
    }
}
exports.default = SlashModule;
//# sourceMappingURL=slash.js.map
