import type { OwnerHandlerContext, OwnerHandlerKey } from './types.js';
import { matchOwnerCommand } from '../commands/owner.meta.js';
import { commandAccess, commandAudience } from './access.js';

export type OwnerRouteResolution =
  | { kind: 'handler'; handlerKey: OwnerHandlerKey; permissionKey: string }
  | {
      kind: 'reply';
      reply?: string;
      reason: string;
      replied: boolean;
      status: 'ignored' | 'denied' | 'invalid';
      denyStickerId?: string;
    };

const desktopOnly = new Set(['/sysfacts', '/thinking', '/prompt', '/note', '/relation']);
export function resolveOwnerRoute(ctx: OwnerHandlerContext): OwnerRouteResolution {
  const { command, parts, subCommand, event, commandDb: db } = ctx;
  const respond = (
    reason: string,
    status: 'invalid' | 'denied' | 'ignored' = 'invalid'
  ): OwnerRouteResolution => ({
    kind: 'reply',
    status,
    reason,
    reply: status === 'ignored' ? undefined : reason,
    replied: status !== 'ignored' && Boolean(ctx.sendMessage),
    ...(status === 'denied' ? { denyStickerId: 'no_permission' } : {}),
  });
  if (!ctx.isWuxinCommand || !parts?.length) return respond('忽略其他机器人的斜杠指令', 'ignored');
  const who = commandAudience(db, event, ctx.permissions.isAdmin);
  if (event.type==='group' && !who.permissions.isOwner && (who.policy.policy==='blocked' ||
      (!who.group?.enabled && !(command==='/group' && subCommand==='add')))) return respond('未开放群指令','ignored');
  if (command === '/preset') return respond('场景预设已停用。本群模式请用 /w mode，全局暂停由所有者控制。');
  if (
    desktopOnly.has(command) ||
    (command === '/profile' && ['show', 'clear', 'samples', 'rule', 'retry'].includes(subCommand)) ||
    (command === '/group' && subCommand === 'profile' && parts[3]?.toLowerCase() === 'clear')
  )
    return respond('这项管理操作已移到 Desktop。查看自己的本群印象请用 /w me。');
  if (command === '/group' && !matchOwnerCommand(parts))
    return respond('用法：/w group add [群名] 或 /w group profile show|update|on|off');
  const entry = matchOwnerCommand(parts);
  if (!entry)
    return respond(
      command === '/'
        ? '用 /w help 查看指令。'
        : command === '/osu'
          ? '未知 osu 子命令，请用 /w osu help 查看。'
          : '未知 Wuxin 指令，请用 /w help 查看。'
    );
  const access = commandAccess(db, event, entry, who);
  if (!access.ok) return respond(access.reason, 'denied');
  if (entry.id === 'memberPolicy' && (!ctx.target || !/^\d{4,20}$/.test(ctx.target) || parts.length > 3))
    return respond('用法：/w ' + command.slice(1) + ' @成员，只能操作当前群的一位成员。');
  if (entry.id === 'modelSet' && parts.length !== 3) return respond('用法：/w model <模型名>');
  return { kind: 'handler', handlerKey: entry.execution.handlerKey, permissionKey: entry.permissionKey };
}
