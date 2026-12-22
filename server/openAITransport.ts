import { execFile } from 'node:child_process';
import path from 'node:path';
import { ProxyAgent } from 'undici';

const OPENAI_ORIGIN = 'https://api.openai.com';
const PROXY_TTL_MS = 60_000;

// Ask Windows to apply its own proxy and bypass rules. This command is fixed:
// the API key, request URL, and body never enter the child process.
function windowsProxy(): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('');
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = "$p = [Net.WebRequest]::GetSystemWebProxy().GetProxy([uri]'https://api.openai.com/v1'); if ($p.IsLoopback) { $p.AbsoluteUri }";
  return new Promise(resolve => {
    execFile(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      { windowsHide: true, timeout: 2500, maxBuffer: 4096, encoding: 'utf8' },
      (err, stdout) => resolve(err ? '' : stdout.trim()));
  });
}

function localProxy(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return '';
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.port === '0') return '';
    return url.origin;
  } catch { return ''; }
}

interface Route {
  proxy: string;
  agent?: ProxyAgent;
  expires: number;
}

export function createOpenAIFetch(readProxy = windowsProxy, request: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  let current: Route | undefined;
  let refreshing: Promise<Route> | undefined;

  function route(): Promise<Route> {
    if (current && Date.now() < current.expires) return Promise.resolve(current);
    if (refreshing) return refreshing;
    refreshing = readProxy().then(value => {
      const proxy = localProxy(value);
      if (current?.proxy !== proxy) {
        const previous = current;
        current = { proxy, agent: proxy ? new ProxyAgent(proxy) : undefined, expires: 0 };
        // Graceful close lets existing chat streams and image responses finish.
        void previous?.agent?.close().catch(() => {});
      }
      current.expires = Date.now() + PROXY_TTL_MS;
      return current;
    }).finally(() => { refreshing = undefined; });
    return refreshing;
  }

  return async (input, init) => {
    const endpoint = new URL(input instanceof Request ? input.url : input);
    if (endpoint.origin !== OPENAI_ORIGIN) return request(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    signal?.throwIfAborted();
    const send = ({ agent }: Route) => {
      signal?.throwIfAborted();
      const options = { ...init, redirect: 'error' as const, ...(agent ? { dispatcher: agent } : {}) };
      return request(input, options);
    };
    const selected = await route();
    try {
      return await send(selected);
    } catch (error) {
      // Only an actively refused local TCP connection is safe to retry. A
      // timeout or reset could mean the provider already accepted the POST.
      const cause = error?.cause;
      if (!selected.agent || cause?.code !== 'ECONNREFUSED' || cause.syscall !== 'connect'
        || cause.port !== Number(new URL(selected.proxy).port || 80)) throw error;
      signal?.throwIfAborted();
      if (current === selected) current.expires = 0;
      if (input instanceof Request || init?.body instanceof ReadableStream) throw error;
      const next = await route();
      if (next.proxy === selected.proxy) throw error;
      return send(next);
    }
  };
}

export const fetchOpenAI = createOpenAIFetch();
