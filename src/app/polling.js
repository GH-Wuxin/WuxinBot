import { useCallback, useEffect, useRef, useState } from 'react';

// A timer never overlaps an earlier read. Explicit refreshes after a mutation
// replace the previous read so a stale response cannot restore the old list.
export function usePollingResource(loader, intervalMs, options = {}) {
  const { enabled = true, immediate = true, initialData = null } = options;
  const { resourceKey, keepPrevious = false } = options;
  const loaderRef = useRef(loader);
  const pending = useRef(null);
  const active = useRef(false);
  const [snapshot, setSnapshot] = useState({ key: resourceKey, data: initialData, error: '' });
  const [loading, setLoading] = useState(Boolean(immediate && enabled && initialData == null));
  useEffect(() => {
    loaderRef.current = loader;
  }, [loader]);

  const refresh = useCallback(async () => {
    if (!active.current) return;
    pending.current?.abort();
    const ticket = new AbortController();
    pending.current = ticket;
    try {
      const next = await loaderRef.current(ticket.signal);
      if (!ticket.signal.aborted) {
        setSnapshot({ key: resourceKey, data: next, error: '' });
        return next;
      }
    } catch (cause) {
      if (!ticket.signal.aborted)
        setSnapshot((old) => ({
          key: resourceKey,
          data: old.key === resourceKey || keepPrevious ? old.data : null,
          error: cause?.message || String(cause),
        }));
    } finally {
      if (pending.current === ticket) {
        pending.current = null;
        setLoading(false);
      }
    }
  }, [resourceKey, keepPrevious]);

  useEffect(() => {
    if (!enabled) return;
    active.current = true;
    const poll = () => {
      if (!document.hidden && !pending.current) void refresh();
    };
    if (immediate) poll();
    const timer = intervalMs > 0 ? window.setInterval(poll, intervalMs) : null;
    if (intervalMs > 0 || document.hidden) document.addEventListener('visibilitychange', poll);
    return () => {
      active.current = false;
      document.removeEventListener('visibilitychange', poll);
      if (timer) window.clearInterval(timer);
      pending.current?.abort();
      pending.current = null;
    };
  }, [enabled, immediate, intervalMs, refresh]);

  // A URL change must not display a different account or message's detail.
  const same = snapshot.key === resourceKey;
  return {
    data: enabled && (same || keepPrevious) ? snapshot.data : initialData,
    error: same && enabled ? snapshot.error : '',
    loading: enabled && (loading || !same),
    refresh,
  };
}
