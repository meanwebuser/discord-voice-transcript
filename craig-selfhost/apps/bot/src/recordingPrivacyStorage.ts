import path from 'node:path';

export function selectRecordingFileBase(options: {
  preset: string;
  recordingId: string;
  persistentRoot: string;
  strictRoot?: string;
}): string {
  const root = options.preset === 'strict'
    ? (options.strictRoot || '/dev/shm/craig-strict')
    : options.persistentRoot;
  return path.join(root, `${options.recordingId}.ogg`);
}

export function sanitizeRecordingInfo(options: {
  preset: string;
  metadata: Record<string, unknown>;
}): Record<string, unknown> {
  if (options.preset === 'strict') {
    return {
      format: options.metadata.format ?? 1,
      privacyMode: 'strict'
    };
  }
  return options.metadata;
}
