import { HttpsProxyAgent } from 'https-proxy-agent';

export function resolveDiscordProxy(env: NodeJS.ProcessEnv = process.env): string | null {
  if ((env.DISCORD_NETWORK_MODE || '').trim().toLowerCase() === 'direct') return null;
  return env.DISCORD_PROXY_URL?.trim() || env.HTTPS_PROXY?.trim() || env.HTTP_PROXY?.trim() || null;
}

export function applyErisProxy(
  options: Record<string, any>,
  proxyUrl?: string | null,
  Agent: new (url: string) => any = HttpsProxyAgent as any
): Record<string, any> {
  const raw = proxyUrl?.trim();
  if (!raw) return options;
  const agent = new Agent(raw);
  return {
    ...options,
    rest: { ...(options.rest || {}), agent },
    ws: { ...(options.ws || {}), agent },
    voice: {
      ...(options.voice || {}),
      ws: { ...(options.voice?.ws || {}), agent }
    }
  };
}
