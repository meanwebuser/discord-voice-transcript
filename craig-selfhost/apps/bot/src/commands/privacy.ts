import { ButtonStyle, CommandContext, ComponentType, SlashCreator } from 'slash-create';

import { buildPrivacyPanel, isTranscriptionConfigured } from '../privacy';
import GeneralCommand from '../slashCommand';

export default class Privacy extends GeneralCommand {
  constructor(creator: SlashCreator) {
    super(creator, {
      name: 'privacy',
      description: 'Open recording and transcription privacy settings.',
      deferEphemeral: true,
      dmPermission: false
    });
    this.filePath = __filename;
  }

  async run(ctx: CommandContext) {
    if (!ctx.guildID) return { content: 'This command is only available in a server.', ephemeral: true };
    const canManageGuild = Boolean(ctx.member?.permissions.has('MANAGE_GUILD'));
    return {
      ...(await buildPrivacyPanel(ctx.guildID, ctx.user.id, canManageGuild)),
      ephemeral: true,
      components: [
        {
          type: ComponentType.ACTION_ROW,
          components: [
            { type: ComponentType.BUTTON, style: ButtonStyle.SUCCESS, label: 'Quick Start', custom_id: 'privacy:guild:quick', disabled: !canManageGuild },
            { type: ComponentType.BUTTON, style: ButtonStyle.PRIMARY, label: 'Private', custom_id: 'privacy:guild:private', disabled: !canManageGuild },
            { type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Strict', custom_id: 'privacy:guild:strict', disabled: !canManageGuild },
            { type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Archive', custom_id: 'privacy:guild:archive', disabled: !canManageGuild }
          ]
        },
        {
          type: ComponentType.ACTION_ROW,
          components: [
            { type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Toggle recording', custom_id: 'privacy:me:recording' },
            { type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Toggle transcription', custom_id: 'privacy:me:transcription', disabled: !isTranscriptionConfigured() },
            { type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Toggle identity', custom_id: 'privacy:me:identity' },
            { type: ComponentType.BUTTON, style: ButtonStyle.DANGER, label: 'Reset mine', custom_id: 'privacy:me:reset' }
          ]
        },
        {
          type: ComponentType.ACTION_ROW,
          components: [
            { type: ComponentType.BUTTON, style: ButtonStyle.SECONDARY, label: 'Refresh', custom_id: 'privacy:refresh' }
          ]
        }
      ]
    };
  }
}
