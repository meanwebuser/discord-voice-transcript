export async function runStartupTaskWithTimeout<T>(options: {
  name: string;
  timeoutMs: number;
  task: () => Promise<T>;
  onError: (message: string, error?: unknown) => void;
}): Promise<{ completed: true; value: T } | { completed: false }> {
  let timer: NodeJS.Timeout | null = null;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${options.name} timed out after ${options.timeoutMs}ms`)), options.timeoutMs);
    });
    const value = await Promise.race([options.task(), timeout]);
    return { completed: true, value };
  } catch (error) {
    options.onError(error instanceof Error ? error.message : `${options.name} failed`, error);
    return { completed: false };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
