import { ProxyAgent, setGlobalDispatcher } from 'undici';
import { resolveDiscordProxy } from './erisProxy';

let configuredProxy: string | null = null;

export function normalizeProxyUrl(value?: string | null): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error(`Unsupported proxy protocol: ${url.protocol}`);
  return url.toString();
}

export function configureGlobalProxy(options: {
  proxyUrl?: string | null;
  ProxyAgent?: new (url: string) => any;
  setGlobalDispatcher?: (dispatcher: any) => void;
}): { configured: boolean; proxyUrl: string | null } {
  const proxyUrl = normalizeProxyUrl(options.proxyUrl ?? resolveDiscordProxy());
  if (!proxyUrl) return { configured: false, proxyUrl: null };
  if (configuredProxy === proxyUrl) return { configured: false, proxyUrl };

  const Agent = options.ProxyAgent || ProxyAgent;
  const setDispatcher = options.setGlobalDispatcher || setGlobalDispatcher;
  setDispatcher(new Agent(proxyUrl));
  configuredProxy = proxyUrl;
  return { configured: true, proxyUrl };
}
