import { inSandbox } from '../../sandboxPolicy.js';
import { socialScope, viewKey } from './state.js';

type NameMap = Map<string, string>;
type Query = (db: any, action: string, params: Record<string, number>, timeout: number) => Promise<any>;

function name(value: unknown, id: string) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100);
  return text === id ? '' : text;
}

function validId(id: string) {
  return Number.isSafeInteger(Number(id)) && Number(id) > 0 && String(Number(id)) === id;
}

// Only a real sender envelope distinguishes a group card from a QQ profile name.
export function senderNameFields(event: any, account: string) {
  const raw = event.raw;
  const id = String(event.userId);
  if (!account || event.source !== 'onebot' || String(raw?.self_id) !== account ||
      String(raw?.user_id) !== id || (raw.sender?.user_id != null && String(raw.sender.user_id) !== id) ||
      raw.message_type !== event.type || (event.type === 'group' && String(raw.group_id) !== String(event.groupId))) return {};
  return {
    groupCard: event.type === 'group' ? name(raw.sender?.card, id) : undefined,
    qqNickname: name(raw.sender?.nickname, id),
  };
}

/** An old nickname can be a card. Never promote it to a global QQ name. */
export function socialMemberNames(db: any, scope: string | null): NameMap {
  const account = String(db.settings?.selfQq || '');
  const names: NameMap = new Map();
  for (const row of db.messages || []) {
    if (row.role !== 'user' || !account || String(row.accountId || '') !== account) continue;
    if (scope && socialScope(row) !== scope) continue;
    const id = String(row.userId);
    const nick = name(row.qqNickname, id);
    const display = scope?.startsWith('group:')
      ? name(row.groupCard, id) || nick || name(row.nickname, id)
      : nick;
    if (display) names.set(id, display);
  }
  if (scope?.startsWith('group:')) {
    for (const member of db.users || []) {
      const id = String(member.userId);
      if ('group:' + member.groupId !== scope || (member.accountId && String(member.accountId) !== account)) continue;
      const card = name(member.groupCard, id);
      const display = card || names.get(id) || name(member.qqNickname, id) || name(member.nickname, id);
      if (display) names.set(id, display);
    }
  }
  return names;
}

// Keep a cold Desktop ranking bounded even if the QQ bridge goes offline.
async function parallel<T>(items: T[], job: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) await job(items[next++]);
  }));
}

export function createSocialNameLookup(query: Query) {
  const cache = new Map<string, { value: string; expires: number }>();
  const pending = new Map<string, Promise<NameMap>>();

  async function lookup(db: any, scope: string | null, ids: string[], key: string): Promise<NameMap> {
    const found: NameMap = new Map();
    const until = Date.now() + 2200;
    const ask = async (action: string, params: Record<string, number>) => {
      const remaining = until - Date.now();
      if (remaining <= 0) return null;
      try { return await query(db, action, params, Math.min(1000, remaining)); }
      catch { return null; }
    };
    const login = await ask('get_login_info', {});
    if (String(login?.user_id) !== String(db.settings.selfQq)) return found;

    const group = scope?.startsWith('group:') ? scope.slice(6) : '';
    const batches = new Map<string, Set<string>>();
    if (group) {
      batches.set(group, new Set(ids));
    } else if (!scope && ids.length > 4) {
      // Global lists may contain hundreds of people. Use each person's known
      // membership for a batch read, but take only the QQ nickname, never card.
      const remaining = new Set(ids);
      for (const room of db.groups || []) {
        const gid = String(room.groupId);
        if (!room.enabled || !validId(gid)) continue;
        const members = new Set<string>();
        for (const id of remaining) {
          if (!db.socialV2?.views?.[viewKey('group:' + gid, id)]) continue;
          members.add(id);
          remaining.delete(id);
        }
        if (members.size) batches.set(gid, members);
      }
    }
    await parallel([...batches], async ([gid, wanted]) => {
      const single = wanted.size === 1;
      const data = single
        ? await ask('get_group_member_info', { group_id: Number(gid), user_id: Number([...wanted][0]) })
        : await ask('get_group_member_list', { group_id: Number(gid) });
      for (const row of single ? [data] : Array.isArray(data) ? data : []) {
        const id = String(row?.user_id);
        if (String(row?.group_id) !== gid || !wanted.has(id)) continue;
        const display = (group && name(row.card, id)) || name(row.nickname, id);
        if (display) found.set(id, display);
      }
    });
    await parallel(ids.filter(id => !found.has(id)), async id => {
      const row = await ask('get_stranger_info', { user_id: Number(id) });
      if (String(row?.user_id) !== id) return;
      const nick = name(row.nick, id) || name(row.nickname, id);
      if (nick) found.set(id, nick);
    });
    for (const id of ids) {
      const value = found.get(id) || '';
      if (!value && Date.now() >= until) continue;
      if (cache.size >= 4096) cache.delete(cache.keys().next().value);
      cache.set(key + id, { value, expires: Date.now() + (value ? 15 * 60_000 : 60_000) });
    }
    return found;
  }

  return async (db: any, scope: string | null, ids: string[], names: NameMap) => {
    const account = String(db.settings?.selfQq || '');
    const url = db.settings?.oneBotHttpUrl;
    if (inSandbox || !url || !validId(account) || (db.socialV2?.account && db.socialV2.account !== account)) return;
    if (scope && scope !== 'private:' + db.settings.ownerQq &&
        !db.groups?.some(g => g.enabled && validId(String(g.groupId)) && 'group:' + g.groupId === scope)) return;
    const key = JSON.stringify([account, url, scope]) + ':';
    const missing = [...new Set(ids)].filter(id => {
      if (names.has(id) || !validId(id)) return false;
      const entry = cache.get(key + id);
      if (!entry || entry.expires <= Date.now()) return true;
      if (entry.value) names.set(id, entry.value);
      return false;
    });
    if (!missing.length) return;
    const batch = key + missing.slice().sort().join(',');
    let work = pending.get(batch);
    if (!work) {
      work = lookup(db, scope, missing, key).finally(() => pending.delete(batch));
      pending.set(batch, work);
    }
    for (const [id, value] of await work) names.set(id, value);
  };
}

export const fillSocialNames = createSocialNameLookup(async (db, action, params, timeout) => {
  const { callOneBotAction } = await import('../../onebot.js');
  return callOneBotAction(db, action, params, timeout);
});
