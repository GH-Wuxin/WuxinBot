import { api, apiUrl } from '../lib/api.js';
import { usePollingResource } from './polling.js';

export function useResource(url, interval = 0, keepPrevious = false, timeoutMs = 18000) {
  return usePollingResource((signal) => api(url, { signal, timeoutMs }), interval, {
    resourceKey: url,
    enabled: Boolean(url),
    keepPrevious,
  });
}

export function useOsuStatus(interval = 10000) {
  return useResource('/api/osu/status', interval, false, 10000);
}

export function useRandomImages() {
  return useResource('/api/random-image', 15000, false, 15000);
}

export const randomImageUrl = (name) => apiUrl('/api/random-image/file?name=' + encodeURIComponent(name));

export function useAgentRuns(query, interval = 5000, enabled = true) {
  const suffix = query ? '?' + new URLSearchParams(query) : '';
  return useResource(enabled ? '/api/agent/runs' + suffix : '', interval);
}

export function useAgentRun(id, interval = 4000) {
  return useResource(id ? '/api/agent/runs?id=' + encodeURIComponent(id) : '', interval);
}

export function usePippiOverview(groupId, filters = {}, { keepPrevious = false } = {}) {
  const params = new URLSearchParams({ groupId, ...filters });
  return useResource(groupId != null ? '/api/pippi/overview?' + params : '', 15000, keepPrevious);
}

export async function readPersonaCatalog(signal) {
  const data = await api('/api/persona/studio', { timeoutMs: 10000, signal });
  return {
    sections: data.sections || [],
    modules: data.modules || [],
    programSections: data.programSections || [],
    archived: data.archived || 0,
  };
}
