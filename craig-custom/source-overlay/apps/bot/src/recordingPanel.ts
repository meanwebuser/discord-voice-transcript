export function normalizeButtonVisual(options: {
  label?: string | null;
  emoji?: unknown | null;
  fallbackLabel: string;
}): { label: string; emoji?: unknown } {
  const label = options.label?.trim() || options.fallbackLabel;
  return options.emoji ? { label, emoji: options.emoji } : { label };
}
