import { useCallback, useSyncExternalStore } from 'react';
import { api } from '../lib/api.js';

// One health request per renderer, shared by the account panel, overview and
// diagnostics. The most time-sensitive visible consumer sets the cadence.
const listeners = new Map();
const initial = { data: null, error: '', refresh };
let snapshot = initial;
let timer;
let pending;
let lastRead = 0;

function schedule() {
  clearTimeout(timer);
  if (!listeners.size || document.hidden || pending) return;
  const interval = Math.min(...listeners.values());
  timer = setTimeout(refresh, Math.max(0, interval - (Date.now() - lastRead)));
}

function refresh() {
  if (pending) return pending;
  clearTimeout(timer);
  // The app state request owns authentication prompts during startup.
  pending = api('/api/health', { timeoutMs: 2800 }, false)
    .then((data) => {
      snapshot = { data, error: '', refresh };
    })
    .catch((error) => {
      snapshot = { data: null, error: error.message || String(error), refresh };
    })
    .finally(() => {
      pending = null;
      lastRead = Date.now();
      for (const notify of listeners.keys()) notify();
      schedule();
    });
  return pending;
}

function visibilityChanged() {
  if (document.hidden) clearTimeout(timer);
  else void refresh();
}

function subscribe(notify, interval) {
  if (!interval) return () => {};
  if (!listeners.size) document.addEventListener('visibilitychange', visibilityChanged);
  listeners.set(notify, interval);
  schedule();
  return () => {
    listeners.delete(notify);
    if (!listeners.size) {
      document.removeEventListener('visibilitychange', visibilityChanged);
      snapshot = initial;
      lastRead = 0;
    }
    schedule();
  };
}

const current = () => snapshot;
const serverSnapshot = () => initial;
export function useHealth(interval = 10000) {
  const listen = useCallback((notify) => subscribe(notify, interval), [interval]);
  return useSyncExternalStore(listen, current, serverSnapshot);
}
