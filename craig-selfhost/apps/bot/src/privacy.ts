import { client as redis } from './redis';

export type PrivacyPreset = 'quick' | 'private' | 'strict' | 'archive';
export type ConsentPolicy = 'opt-out' | 'opt-in' | 'everyone';
export type IdentityMode = 'discord' | 'anonymous';

export interface GuildPrivacySettings {
  preset: PrivacyPreset;
  consentPolicy: ConsentPolicy;
  identityMode: IdentityMode;
  deleteAudioAfterTranscription: boolean;
  deleteAudioOnTranscriptionError: boolean;
  transcriptRetentionHours: number;
  retainTranscripts: boolean;
  cacheTranscriptions: boolean;
}

export interface UserPrivacySettings {
  recordingEnabled: boolean | null;
  transcriptionEnabled: boolean | null;
  identityVisible: boolean | null;
}

export const PRESETS: Record<PrivacyPreset, GuildPrivacySettings> = {
  quick: {
    preset: 'quick',
    consentPolicy: 'opt-out',
    identityMode: 'discord',
    deleteAudioAfterTranscription: true,
    deleteAudioOnTranscriptionError: false,
    transcriptRetentionHours: 24,
    retainTranscripts: false,
    cacheTranscriptions: false
  },
  private: {
    preset: 'private',
    consentPolicy: 'opt-in',
    identityMode: 'anonymous',
    deleteAudioAfterTranscription: true,
    deleteAudioOnTranscriptionError: false,
    transcriptRetentionHours: 1,
    retainTranscripts: false,
    cacheTranscriptions: false
  },
  strict: {
    preset: 'strict',
    consentPolicy: 'opt-in',
    identityMode: 'anonymous',
    deleteAudioAfterTranscription: true,
    deleteAudioOnTranscriptionError: true,
    transcriptRetentionHours: 0,
    retainTranscripts: false,
    cacheTranscriptions: false
  },
  archive: {
    preset: 'archive',
    consentPolicy: 'opt-out',
    identityMode: 'discord',
    deleteAudioAfterTranscription: false,
    deleteAudioOnTranscriptionError: false,
    transcriptRetentionHours: 0,
    retainTranscripts: true,
    cacheTranscriptions: true
  }
};

const guildKey = (guildId: string) => `privacy:guild:${guildId}`;
const userKey = (guildId: string, userId: string) => `privacy:user:${guildId}:${userId}`;

export async function getGuildPrivacy(guildId: string): Promise<GuildPrivacySettings> {
  const raw = await redis.get(guildKey(guildId));
  if (!raw) return PRESETS.quick;
  try {
    const parsed = JSON.parse(raw) as Partial<GuildPrivacySettings>;
    const base = parsed.preset && parsed.preset in PRESETS ? PRESETS[parsed.preset] : PRESETS.quick;
    return { ...base, ...parsed };
  } catch {
    return PRESETS.quick;
  }
}

export async function setGuildPrivacyPreset(guildId: string, preset: PrivacyPreset): Promise<GuildPrivacySettings> {
  const settings = PRESETS[preset];
  await redis.set(guildKey(guildId), JSON.stringify(settings));
  return settings;
}

export async function getUserPrivacy(guildId: string, userId: string): Promise<UserPrivacySettings> {
  const raw = await redis.get(userKey(guildId, userId));
  if (!raw) return { recordingEnabled: null, transcriptionEnabled: null, identityVisible: null };
  try {
    return { recordingEnabled: null, transcriptionEnabled: null, identityVisible: null, ...JSON.parse(raw) };
  } catch {
    return { recordingEnabled: null, transcriptionEnabled: null, identityVisible: null };
  }
}

export async function setUserPrivacy(guildId: string, userId: string, patch: Partial<UserPrivacySettings>): Promise<UserPrivacySettings> {
  const current = await getUserPrivacy(guildId, userId);
  const next = { ...current, ...patch };
  await redis.set(userKey(guildId, userId), JSON.stringify(next));
  return next;
}

export async function resetUserPrivacy(guildId: string, userId: string): Promise<void> {
  await redis.del(userKey(guildId, userId));
}

export function effectiveRecordingEnabled(guild: GuildPrivacySettings, user: UserPrivacySettings): boolean {
  if (user.recordingEnabled !== null) return user.recordingEnabled;
  return guild.consentPolicy !== 'opt-in';
}

export function effectiveTranscriptionEnabled(guild: GuildPrivacySettings, user: UserPrivacySettings): boolean {
  if (!effectiveRecordingEnabled(guild, user)) return false;
  if (user.transcriptionEnabled !== null) return user.transcriptionEnabled;
  return guild.consentPolicy !== 'opt-in';
}

/** Return whether the optional OpenAI-compatible transcription service is configured. */
export function isTranscriptionConfigured(): boolean {
  return process.env.CRAIG_TRANSCRIBE_ENABLED === '1' && Boolean(process.env.WHISPER_BASE_URL?.trim());
}

export function effectiveIdentityVisible(guild: GuildPrivacySettings, user: UserPrivacySettings): boolean {
  if (user.identityVisible !== null) return user.identityVisible;
  return guild.identityMode === 'discord';
}

export async function shouldRecordUser(guildId: string, userId: string): Promise<boolean> {
  const [guild, user] = await Promise.all([getGuildPrivacy(guildId), getUserPrivacy(guildId, userId)]);
  return effectiveRecordingEnabled(guild, user);
}

export async function shouldTranscribeUser(guildId: string, userId: string): Promise<boolean> {
  const [guild, user] = await Promise.all([getGuildPrivacy(guildId), getUserPrivacy(guildId, userId)]);
  return effectiveTranscriptionEnabled(guild, user);
}


const yesNo = (value: boolean) => (value ? '✅ enabled' : '⛔ disabled');

export async function buildPrivacyPanel(guildId: string, userId: string, canManageGuild: boolean) {
  const [guild, user] = await Promise.all([getGuildPrivacy(guildId), getUserPrivacy(guildId, userId)]);
  return {
    content: [
      '## Recording privacy',
      `**Server preset:** ${guild.preset}`,
      `**Consent:** ${guild.consentPolicy}`,
      `**Names in transcript:** ${guild.identityMode}`,
      `**Delete audio after transcription:** ${guild.deleteAudioAfterTranscription ? 'yes' : 'no'}`,
      `**Transcript retention:** ${guild.transcriptRetentionHours ? `${guild.transcriptRetentionHours}h` : 'ephemeral / operator policy'}`,
      '',
      '### Your effective settings',
      `**Recording:** ${yesNo(effectiveRecordingEnabled(guild, user))}`,
      `**Transcription:** ${isTranscriptionConfigured() ? yesNo(effectiveTranscriptionEnabled(guild, user)) : '⛔ unavailable — operator must configure an STT server'}`,
      `**Identity:** ${effectiveIdentityVisible(guild, user) ? 'Discord name' : 'anonymous'}`,
      '',
      canManageGuild
        ? 'Use the first row to choose a server preset. The second row changes only your own settings.'
        : 'The server preset can only be changed by a member with **Manage Server**. The second row changes only your own settings.'
    ].join('\n')
  };
}


export interface TranscriptIdentity {
  displayName: string;
  mention: string;
  persistedUserId: string | null;
  persistedUsername: string;
}

export async function resolveTranscriptIdentity(
  guildId: string,
  userId: string,
  user: { username?: string | null; globalName?: string | null },
  anonymousAlias: string
): Promise<TranscriptIdentity> {
  const [guild, prefs] = await Promise.all([getGuildPrivacy(guildId), getUserPrivacy(guildId, userId)]);
  if (!effectiveIdentityVisible(guild, prefs)) {
    return {
      displayName: anonymousAlias,
      mention: anonymousAlias,
      persistedUserId: null,
      persistedUsername: anonymousAlias
    };
  }
  const displayName = user.globalName || user.username || 'Unknown user';
  return {
    displayName,
    mention: `<@${userId}>`,
    persistedUserId: userId,
    persistedUsername: displayName
  };
}


export function buildRecordingPrivacyNotice(settings: Pick<GuildPrivacySettings, 'preset' | 'consentPolicy' | 'identityMode' | 'deleteAudioAfterTranscription' | 'transcriptRetentionHours'>): string {
  const retention = settings.transcriptRetentionHours
    ? `${settings.transcriptRetentionHours} hours`
    : 'ephemeral / operator policy';
  return [
    `**Privacy mode:** ${settings.preset}`,
    `**Consent:** ${settings.consentPolicy}`,
    `**Transcript identity:** ${settings.identityMode}`,
    settings.deleteAudioAfterTranscription
      ? '**Raw audio:** deleted after transcription'
      : '**Raw audio:** retained by server policy',
    `**Transcript retention:** ${retention}`,
    '',
    settings.consentPolicy === 'opt-out'
      ? 'By default, participants are recorded and transcribed. Use the buttons below to opt out.'
      : 'Only participants who opt in are recorded and transcribed.'
  ].join('\n');
}
