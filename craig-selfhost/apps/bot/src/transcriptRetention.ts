import { rm } from 'node:fs/promises';

export function retentionDelayMs(hours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  return Math.floor(hours * 60 * 60 * 1000);
}

export async function deleteTranscriptArtifacts(paths: string[]): Promise<void> {
  await Promise.all(paths.map((file) => rm(file, { force: true })));
}

export function scheduleDiscordDeletion(options: {
  channelId: string;
  messageIds: string[];
  delayMs: number;
  deleteMessage: (channelId: string, messageId: string) => Promise<unknown>;
  setTimer?: (fn: () => void, delay: number) => unknown;
}): unknown {
  const setTimer = options.setTimer || setTimeout;
  return setTimer(() => {
    void Promise.all(
      options.messageIds.map((id) => options.deleteMessage(options.channelId, id).catch(() => null))
    );
  }, Math.max(0, options.delayMs));
}
