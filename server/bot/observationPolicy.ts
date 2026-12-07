// Only this room's incoming messages may enter background observation.
// Recheck after every await. A room being disabled and enabled again must
// also invalidate queued work, even if its final settings look identical.
export function roomAllowsObservation(db: any, groupId: string): boolean {
  const group = db.groups?.find((g: any) => String(g.groupId) === groupId);
  return Boolean(db.settings?.selfQq && db.settings.presenceEnabled && db.settings.llmEnabled !== false
    && !db.settings.globalPaused && group?.enabled && ['mention','light','natural'].includes(group.mode));
}

export function blockedMember(db: any, groupId: string, id: unknown): boolean {
  return db.users?.some((u: any) => String(u.groupId) === groupId && String(u.userId) === String(id) && u.policy === 'blocked') || false;
}

export function observationKey(db: any, groupId: string): string {
  if (!roomAllowsObservation(db, groupId)) return '';
  const blocked = (db.users || []).filter((u: any) => String(u.groupId) === groupId && u.policy === 'blocked')
    .map((u: any) => String(u.userId)).sort();
  return JSON.stringify([String(db.settings.selfQq), groupId, blocked]);
}

const observers = new Set<(db: any) => void>();
export function onObservationPolicyChange(fn: (db: any) => void) { observers.add(fn); }
export function notifyObservationPolicy(db: any) {
  for (const fn of observers) fn(db);
}

// No legacy text is assigned a public audience. Even per-room summaries in
// v1 could be derived from the old shared focus. Keep the originals local.
export function isolateObservations(db: any) {
  const social = db.socialV2;
  if (!social) return;
  const state = social.presence;
  const account = String(db.settings?.selfQq || '');
  const archive = (reason: string, value: unknown) => {
    social.observationArchive ||= [];
    social.observationArchive.push({ reason, at: new Date().toISOString(), value: JSON.parse(JSON.stringify(value)) });
  };
  if (state && (state.version !== 2 || state.account !== account)) {
    archive(state.version !== 2 ? 'legacy' : 'account', state);
    delete social.presence;
  } else if (state) {
    for (const [groupId, room] of Object.entries<any>(state.groups)) {
      if (Object.keys(room.people || {}).some(id => blockedMember(db, groupId, id))) {
        archive('blocked', {account, groupId, room});
        delete state.groups[groupId];
      }
    }
  }
  if (db.settings?.llmEnabled === false || db.settings?.globalPaused || !db.settings?.socialV2Enabled) {
    if (social.reflectionQueue?.length) social.reflectionQueue = [];
  }
}
