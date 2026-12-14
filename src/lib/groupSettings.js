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
