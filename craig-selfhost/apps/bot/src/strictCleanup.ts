import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export async function cleanupStrictRecordingRoot(options: {
  root: string;
  removeAll?: boolean;
  now?: number;
  maxAgeMs?: number;
}): Promise<{ deleted: number }> {
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? 60 * 60 * 1000;
  let entries: string[] = [];
  try {
    entries = await readdir(options.root);
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { deleted: 0 };
    throw error;
  }

  let deleted = 0;
  for (const name of entries) {
    const file = path.join(options.root, name);
    try {
      const info = await stat(file);
      if (!info.isFile()) continue;
      if (!options.removeAll && now - info.mtimeMs < maxAgeMs) continue;
      await rm(file, { force: true });
      deleted++;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return { deleted };
}
