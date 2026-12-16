import { commandDeniedReply, commandRoleLevel, hasCommandPermission, userCommandRoleId } from '../commands.js';
import { allowedInOsuMode, type OwnerCommandMeta } from '../commands/owner.meta.js';
import { getUserPolicy } from '../gate.js';
import { isSystemOwner } from '../social/state.js';
import { getExperience } from '../experience.js';
import { isLlmEnabled } from '../../llmPolicy.js';

export function commandAudience(db: any, event: any, adminHint = false) {
  const policy = getUserPolicy(db, event.groupId, event.userId);
  const owner = isSystemOwner(db, event);
  const role = userCommandRoleId(db, policy, { isOwner: owner, isAdmin: false });
  const admin =
    event.type === 'group' &&
    (adminHint ||
      ['admin', 'owner'].includes(event.senderRole) ||
      policy.policy === 'admin' ||
      policy.allowCommands === true ||
      (role !== 'owner' &&
        commandRoleLevel(db, 'admin') > 0 &&
        commandRoleLevel(db, role) >= commandRoleLevel(db, 'admin')));
  return {
    policy,
    permissions: { isOwner: owner, isAdmin: admin },
    group: db.groups?.find((g) => String(g.groupId) === String(event.groupId)),
  };
}

export function commandAccess(db: any, event: any, entry: OwnerCommandMeta, who = commandAudience(db, event)) {
  const { policy, permissions, group } = who;
  const owner = permissions.isOwner;
  const deny = (reason: string, state: 'disabled' | 'needs_permission' = 'needs_permission') => ({
    ok: false,
    reason,
    state,
  });
  if (
    (event.accountId || event.raw?.self_id) &&
    db.settings.selfQq &&
    String(event.accountId || event.raw.self_id) !== String(db.settings.selfQq)
  )
    return deny('机器人账号已变化。', 'disabled');
  if (entry.role === 'owner' && !owner) return deny('只有所有者可以使用这个指令。');
  if (event.type === 'private' && !owner) return deny('私聊仅对所有者开放。');
  if (entry.scope !== 'any' && entry.scope !== event.type)
    return deny(entry.scope === 'private' ? '这个指令仅限所有者私聊使用。' : '请在目标群使用。', 'disabled');
  if (event.type === 'group') {
    if (policy.policy === 'blocked' && !owner) return deny('当前无法使用群指令。');
    if (group?.mode === 'osu' && !allowedInOsuMode(entry)) return deny('本群仅开放 osu! 指令。', 'disabled');
    if (!group?.enabled && entry.id !== 'groupAdd' && !['pause', 'resume'].includes(entry.id))
      return deny('本群尚未启用。', 'disabled');
  }
  if (!owner && !hasCommandPermission(db, policy, permissions, entry.permissionKey))
    return deny(commandDeniedReply(db, entry.permissionKey));
  if (entry.level && !owner && !permissions.isAdmin && getExperience(db, event.userId).level < entry.level)
    return deny('达到 Lv.' + entry.level + '（' + entry.level * 100 + 'pp）后可使用，进度见 /w lv。');
  if (entry.needsLlm && (!isLlmEnabled(db) || db.settings.globalPaused || group?.mode === 'silent'))
    return deny('本会话当前没有开启模型回复。', 'disabled');
  return { ok: true, reason: '', state: 'command_only' as const };
}
