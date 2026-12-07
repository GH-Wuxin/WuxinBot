import { messageAccount } from '../messageFacts.js';
import { isKnownExternalBot } from './gate.js';
import { fields } from './profileV3.js';

// Existing top-level profiles may mix accounts, groups and private messages.
// They stay available in Desktop. Only these explicitly scoped profiles are
// eligible for model input and QQ output.
export function memoryOwner(db: any, userId: unknown) {
  return (db.memories || []).find((row: any) => String(row.userId) === String(userId));
}

export function permitsMemory(db: any, event: any, userId = event.userId, owner = memoryOwner(db, userId)) {
  const user = String(userId || '');
  const account = messageAccount(db, event);
  const group = String(event.groupId || '');
  if (!user || !account || !group || group === 'private' || event.type !== 'group') return false;
  if (event.raw?.self_id && String(event.raw.self_id) !== account) return false;
  if (event.accountId && String(event.accountId) !== account) return false;
  if (db.settings.memoryEnabled === false || db.settings.globalPaused || user === account
      || user === String(db.settings.ownerQq || '') || isKnownExternalBot({userId:user}, db.settings)) return false;
  const room = db.groups?.find((g: any) => String(g.groupId) === group);
  if (!room?.enabled || room.mode === 'osu') return false;
  if (db.users?.some((u: any) => String(u.groupId) === group && String(u.userId) === user && u.policy === 'blocked')) return false;
  return owner?.enabled !== false;
}

export function conversationMemory(db: any, event: any, userId = event.userId) {
  if (!permitsMemory(db, event, userId)) return undefined;
  const account = messageAccount(db, event);
  const owner = memoryOwner(db, userId);
  return owner?.profiles?.find((p: any) => p.accountId === account && p.groupId === String(event.groupId)
    && p.userId === String(userId) && (!event.profileId || p.id === event.profileId));
}

export function memoryEvent(profile: any) {
  return { type: 'group', accountId: profile.accountId, groupId: profile.groupId,
    userId: profile.userId, profileId: profile.id, messageId: 'memory-' + profile.id };
}

export function activeProfiles(db: any, user?: unknown) {
  const owners = user === undefined ? db.memories || [] : [memoryOwner(db, user)];
  return owners.flatMap((owner: any) => (owner?.profiles || []).filter((profile: any) =>
    String(owner.userId) === profile.userId && permitsMemory(db, memoryEvent(profile), profile.userId, owner)));
}

export function hasLegacyMemory(owner: any) {
  return Boolean(owner && (owner.samples?.length || owner.manualNotes || owner.recentDynamics?.length
    || fields.some(key => owner[key])));
}

// Desktop can inspect an old profile without making it eligible for chat.
// Never serialize the internal work queue or every group's samples into state.
export function desktopMemory(owner: any, includeSamples = true, selected?: string) {
  const profiles = [...(owner.profiles || [])].sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const current = selected === 'legacy' ? undefined : (selected ? profiles.find(p => p.id === selected) : profiles[0]);
  const { profiles: _profiles, ...base } = owner;
  const value = current ? {
    ...current, userId: owner.userId, nickname: owner.nickname, enabled: owner.enabled,
    importanceLevel: owner.importanceLevel, importanceLabel: owner.importanceLabel,
    manualNotes: current.manualNotes || '', updatedAt: owner.updatedAt,
  } : base;
  delete value.pendingIds;
  value.profileId = current?.id || 'legacy';
  value.profileChoices = profiles.map(p => ({ id:p.id, groupId:p.groupId, accountId:p.accountId }));
  if (!profiles.length || hasLegacyMemory(owner)) value.profileChoices.push({id:'legacy'});
  if (!includeSamples) {
    delete value.samples;
    delete value.recentDynamics;
    delete value.profileMeta;
  } else {
    value.samples = (value.samples || []).slice(-10).map((sample: any) => ({
      ...sample, context: sample.context ? { ...sample.context, nearby: [] } : sample.context,
    }));
  }
  return value;
}

// Revoke queued work even if a switch is turned off and on again before the
// provider returns. Never revive references collected before revocation.
export function revokeUnavailableProfiles(db: any) {
  for (const owner of db.memories || []) {
    for (const profile of owner.profiles || []) {
      const blocked = db.settings.llmEnabled === false || !permitsMemory(db, memoryEvent(profile), profile.userId, owner);
      if (blocked === Boolean(profile.suspended)) continue;
      profile.suspended = blocked;
      if (blocked) {
        profile.revision++;
        profile.pendingIds = [];
        profile.pendingCount = 0;
      }
    }
  }
}

// Group and pair summaries have their own prompts. Apply the same source
// permissions here so they cannot recover text excluded from personal memory.
export function profileMessages(db: any, groupId: string, limit: number) {
  const account = String(db.settings.selfQq || '');
  const allowed = new Map<string, boolean>();
  const rows = [];
  for (let i = db.messages.length - 1; i >= 0 && rows.length < limit; i--) {
    const row = db.messages[i];
    if (row.type !== 'group' || row.role !== 'user' || row.inContext !== true ||
        row.accountId !== account || String(row.groupId) !== String(groupId)) continue;
    if (!allowed.has(row.userId)) allowed.set(row.userId, permitsMemory(db, row));
    if (allowed.get(row.userId)) rows.push(row);
  }
  return rows.reverse();
}

export function checkProfileSources(db: any, groupId: string, ids: string[], account: string) {
  if (!account || String(db.settings.selfQq) !== account) throw new Error('画像账号已切换');
  const wanted = new Set(ids);
  const rows = db.messages.filter((row:any) => wanted.has(row.id));
  const people = new Set<string>();
  for (const row of rows) {
    if (row.type !== 'group' || row.groupId !== String(groupId) || row.accountId !== account ||
        row.inContext !== true || row.role !== 'user') throw new Error('画像来源已不可用');
    people.add(row.userId);
  }
  if (rows.length !== wanted.size || [...people].some(userId => !permitsMemory(db,{type:'group', groupId, userId}))) {
    throw new Error('画像来源已不可用');
  }
}
