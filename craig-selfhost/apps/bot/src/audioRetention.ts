import { rm } from 'node:fs/promises';

export interface CleanupRecordingAudioOptions {
  fileBase: string;
  deleteAudioAfterTranscription: boolean;
  transcriptionCompleted: boolean;
  deleteOnError?: boolean;
}

export async function cleanupRecordingAudio(options: CleanupRecordingAudioOptions): Promise<{ deleted: boolean; paths: string[] }> {
  const shouldDelete = options.deleteAudioAfterTranscription
    && (options.transcriptionCompleted || Boolean(options.deleteOnError));
  const paths = [options.fileBase, `${options.fileBase}.data`, `${options.fileBase}.info`];
  if (!shouldDelete) return { deleted: false, paths };
  await Promise.all(paths.map((file) => rm(file, { force: true })));
  return { deleted: true, paths };
}
