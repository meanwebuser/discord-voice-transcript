import { client as redis } from './redis';

const RETENTION_QUEUE_KEY = 'retention:jobs';

export interface RetentionJob {
  id: string;
  dueAt: number;
  files: string[];
  channelId?: string;
  messageIds: string[];
}

export async function enqueueRetentionJob(job: RetentionJob): Promise<void> {
  await redis.zadd(RETENTION_QUEUE_KEY, job.dueAt, JSON.stringify(job));
}

export async function processDueRetentionJobs(options: {
  now?: number;
  deleteFiles: (paths: string[]) => Promise<unknown>;
  deleteMessage: (channelId: string, messageId: string) => Promise<unknown>;
}): Promise<{ processed: number; failed: number }> {
  const now = options.now ?? Date.now();
  const rawJobs = await redis.zrangebyscore(RETENTION_QUEUE_KEY, '-inf', now);
  let processed = 0;
  let failed = 0;

  for (const raw of rawJobs) {
    try {
      const job = JSON.parse(raw) as RetentionJob;
      await options.deleteFiles(job.files || []);
      if (job.channelId) {
        await Promise.all((job.messageIds || []).map((id) => options.deleteMessage(job.channelId!, id).catch(() => null)));
      }
      await redis.zrem(RETENTION_QUEUE_KEY, raw);
      processed++;
    } catch {
      failed++;
    }
  }
  return { processed, failed };
}
