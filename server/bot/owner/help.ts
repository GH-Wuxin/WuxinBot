import { OWNER_COMMANDS, type OwnerCommandMeta } from '../commands/owner.meta.js';
import { getAllCommandHelpEntries } from '../commands/index.js';
import { userCommandRoleId, commandRoleName } from '../commands.js';
import { getExperience, levelToPp } from '../experience.js';
import { commandAccess, commandAudience } from './access.js';
import { sendCommandCard } from './cards.js';
import { sendForwardText } from '../reply.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './types.js';

export const ownerHelpEntries = () => getAllCommandHelpEntries().filter((d) => d.namespace === 'wuxin');
const groups: Record<string, string> = {
  osu: 'osu!',
  成员: '个人',
  等级: '个人',
  群聊设置: '群聊',
  成员管理: '管理',
};
export function availableCommands(ctx: OwnerHandlerContext) {
  const { event, commandDb: db } = ctx;
  const who = commandAudience(db, event, ctx.permissions.isAdmin);
  return OWNER_COMMANDS.filter((m) => commandAccess(db, event, m, who).ok);
}
function details(m: OwnerCommandMeta) {
  return [
    m.syntax,
    m.description,
    m.aliases.length ? '兼容写法 · ' + m.aliases.map((a) => '/w ' + a).join('、') : '',
    m.example,
    m.level ? '个人等级 · Lv.' + m.level : '',
    m.scope === 'global' ? '全局管理 · 所有者可在群聊或私聊使用' : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function ownerHelpHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const { event, sendMessage } = ctx;
  const all = availableCommands(ctx);
  const osuOnly = ctx.commandDb.groups.find((g) => String(g.groupId) === String(event.groupId))?.mode === 'osu';
  const arg = ctx.command === '/osu' || (osuOnly && !ctx.commandArgs) ? 'osu' : ctx.commandArgs.toLowerCase();
  const group = Object.hasOwn(groups, arg) ? groups[arg] : arg;
  const category = all.filter((m) => m.group === group);
  if (arg && !category.length) {
    const exact = all.filter((m) => m.path === arg || m.aliases.includes(arg) || m.commandPath === '/' + arg);
    if (!exact.length) {
      const reason = '没有匹配的可用指令，输入 /w help 查看本会话菜单。';
      if (sendMessage) await sendMessage(event, reason);
      return { replied: !!sendMessage, reason, status: 'invalid' };
    }
    if (sendMessage) await sendForwardText(sendMessage, event, '指令用法', exact.map(details).join('\n\n'));
  } else {
    const items = arg ? category : all;
    const compact = !arg && items.length > 21;
    const rows: string[][] = [];
    for (const name of new Set(items.map((m) => m.group))) {
      const entries = items.filter((m) => m.group === name && m.id !== 'osuHelp');
      if (!entries.length) continue;
      if (compact)
        rows.push([
          '/w help ' + name,
          entries
            .slice(0, 3)
            .map((e) => e.path)
            .join(' · '),
        ]);
      else {
        if (!arg) rows.push([name, '', 'section']);
        for (const e of entries) rows.push(['/w ' + e.path, e.description]);
      }
    }
    await sendCommandCard(
      ctx,
      arg ? group + ' 指令' : '可用指令',
      'COMMANDS',
      rows,
      compact ? '输入分类查看全部用法' : '输入 /w help 指令名 查看用法与示例'
    );
  }
  return { replied: !!sendMessage, reason: '显示指令帮助' };
}

export async function ownerMyHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const role = userCommandRoleId(db, ctx.commandUserPolicy, ctx.permissions);
  const exp = getExperience(db, ctx.event.userId);
  const available = availableCommands(ctx);
  const unlock = OWNER_COMMANDS.filter((m) => m.level > exp.level).sort((a, b) => a.level - b.level)[0];
  const rows = [
    ['当前身份', commandRoleName(db, role)],
    ['聊天等级', 'Lv.' + exp.level + ' · ' + levelToPp(exp.level) + 'pp'],
    ['osu! 账号', db.osuBindings?.[ctx.event.userId] ? '已绑定' : '未绑定 · /w bind'],
    ['当前可用', available.length + ' 项'],
    [
      '个人指令',
      available
        .filter((m) => m.level)
        .map((m) => '/w ' + m.path)
        .join('  ') || '尚未解锁',
    ],
  ];
  if (unlock && !ctx.permissions.isOwner && !ctx.permissions.isAdmin)
    rows.push(['下一项', 'Lv.' + unlock.level + ' · /w ' + unlock.path]);
  await sendCommandCard(ctx, '我的权限', 'MY ACCOUNT', rows);
  return { replied: !!ctx.sendMessage, reason: '查看个人权限' };
}
