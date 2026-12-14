// Polls are shared. A mutation response supersedes any earlier read, even if
// the Desktop bridge completes that read after cancellation.
export function createConsoleStateReader(request, apply, report) {
  let revision = '';
  let active = null;

  function cancel() {
    const pending = active;
    active = null;
    pending?.controller.abort();
  }

  function accept(data, fallbackRevision = '') {
    revision = data.revision || fallbackRevision;
    apply(data);
    report('');
  }

  async function read(ticket) {
    const signal = ticket.controller.signal;
    try {
      const next = await request('/api/state/revision', { signal, timeoutMs: 5000 });
      if (active !== ticket) return;
      if (revision && next.revision === revision) {
        report('');
        return;
      }
      const state = await request('/api/state', { signal, timeoutMs: 10000 });
      if (active === ticket) accept(state, next.revision);
    } catch (error) {
      if (active === ticket && !signal.aborted) report(error?.message || String(error));
    } finally {
      if (active === ticket) active = null;
    }
  }

  function poll() {
    if (active) return active.promise;
    const ticket = { controller: new AbortController() };
    active = ticket;
    ticket.promise = read(ticket);
    return ticket.promise;
  }

  async function refresh(snapshot) {
    cancel();
    if (snapshot?.db?.settings) {
      accept(snapshot);
      return;
    }
    // Older endpoints may only acknowledge a write. Fetch a fresh snapshot.
    revision = '';
    await poll();
  }

  return { poll, refresh, cancel };
}
