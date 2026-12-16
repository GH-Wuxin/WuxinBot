// Owner command handler for /w member-policy commands (/op, /deop, /ban, ...).
// Decomposed from server/bot/ownerCommands.ts; dispatch already handled
// unknown/usage/permission checks, so only the DB update + reply remain.
import { describePolicy } from '../prompt.js';
import { updateDb, nowIso } from '../../store.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './types.js';

export async function ownerMemberPolicyHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  updateDb((draft) => {
    const existingIndex = draft.users.findIndex(
      (user) => String(user.groupId) === String(ctx.groupId) && String(user.userId) === String(ctx.target)
    );
    const old = draft.users[existingIndex];
    const adminChange = ['/op', '/deop', '/设管理员', '/取消管理员'].includes(ctx.command);
    const grant = ctx.policyMap[ctx.command] === 'admin';
    const policy = adminChange
      ? old?.policy === 'admin'
        ? 'normal'
        : old?.policy || 'normal'
      : ctx.policyMap[ctx.command];
    const entry = {
      groupId: ctx.groupId,
      userId: ctx.target,
      nickname: old?.nickname || ctx.target,
      policy,
      attentionLevel: adminChange ? (old?.attentionLevel ?? 3) : policy === 'priority' ? 5 : 3,
      allowCommands: adminChange ? grant : !!old?.allowCommands || old?.policy === 'admin',
      commandRoleId: adminChange ? (grant ? 'admin' : '') : old?.commandRoleId || '',
    };
    if (existingIndex >= 0)
      draft.users[existingIndex] = { ...draft.users[existingIndex], ...entry, updatedAt: nowIso() };
    else draft.users.push({ ...entry, id: crypto.randomUUID(), createdAt: nowIso(), updatedAt: nowIso() });
    draft.adminActions.push({
      id: crypto.randomUUID(),
      operatorUserId: ctx.event.userId,
      action: ctx.command,
      targetUserId: ctx.target,
      groupId: ctx.groupId,
      detail: `设置为 ${ctx.policyMap[ctx.command]}`,
      createdAt: nowIso(),
    });
  });

  const reply = ['/deop', '/取消管理员'].includes(ctx.command)
    ? '已取消该成员的机器人管理权限，其他设置保留。'
    : `已把 ${ctx.target} 设置为 ${describePolicy(ctx.policyMap[ctx.command])}。`;
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
  return { replied: Boolean(ctx.sendMessage), reason: reply };
}
