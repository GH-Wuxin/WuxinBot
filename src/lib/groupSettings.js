import { api } from './api.js';

// POST /api/groups replaces the policy. Every switch must carry the other
// policy fields too, including a zero-second cooldown. Drawing has its own API.
export function groupSettings(group, patch) {
  return {
    groupId: group.groupId,
    name: group.name || group.groupId,
    enabled: Boolean(group.enabled),
    mode: group.mode || 'mention',
    maxPerHour: group.maxPerHour ?? 20,
    cooldownSec: group.cooldownSec ?? 30,
    randomImageEnabled: group.randomImageEnabled,
    randomImageRate: group.randomImageRate,
    ...patch,
  };
}

export function updateGroupSettings(group, patch = {}) {
  if ('pippiDrawEnabled' in patch) {
    return api('/api/groups/' + encodeURIComponent(group.groupId) + '/draw', {
      method: 'PATCH', body: { pippiDrawEnabled: patch.pippiDrawEnabled }, timeoutMs: 15000,
    });
  }
  return api('/api/groups', { method: 'POST', body: groupSettings(group, patch), timeoutMs: 15000 });
}
