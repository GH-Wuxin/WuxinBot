// Pure data shared by Desktop, the QQ router, help, KB and Pippi's tools.
import type { CommandDiscoverability, CommandPermission, CommandVisibility } from './types.js';
import type { OwnerHandlerKey } from './types.js';

export const memberPolicies = {
  op: 'admin',
  deop: 'normal',
  ban: 'blocked',
  unban: 'normal',
  trust: 'whitelist',
  focus: 'priority',
  quiet: 'muted',
  normal: 'normal',
} as const;
const memberAliases = {
  设管理员: 'op',
  取消管理员: 'deop',
  拉黑: 'ban',
  取消拉黑: 'unban',
  白名单: 'trust',
  重点关注: 'focus',
  少回应: 'quiet',
  正常: 'normal',
};
export const POLICY_MAP = Object.fromEntries([
  ...Object.entries(memberPolicies).map(([key, value]) => ['/' + key, value]),
  ...Object.entries(memberAliases).map(([key, value]) => ['/' + key, memberPolicies[value]]),
]);
export const isMemberPolicyCommand = (command: string) => Object.hasOwn(POLICY_MAP, command);

type Scope = 'any' | 'group' | 'global';
type Role = 'guest' | 'admin' | 'owner';
type Options = {
  role?: Role;
  scope?: Scope;
  aliases?: string[];
  key?: string;
  handler?: OwnerHandlerKey;
  level?: number;
  needsLlm?: boolean;
  example?: string;
};
const osu = 'osu!',
  personal = '个人',
  room = '群聊',
  control = '管理',
  system = '系统';
function cmd(
  id:
    | OwnerHandlerKey
    | 'osuUpdate'
    | 'skillCompare'
    | 'osuHelp'
    | 'osuBind'
    | 'osuClearBind'
    | 'osuClearCache'
    | 'osuClearRecommend'
    | 'osuClearCooldown'
    | 'affinityRankGlobal'
    | 'whyRequest'
    | 'summarizeLarge',
  path: string,
  args: string,
  description: string,
  group: string,
  options: Options = {}
) {
  const role = options.role ?? 'guest';
  const permission: CommandPermission = role === 'guest' ? 'all' : role === 'admin' ? 'group_admin' : 'owner';
  const visibility: CommandVisibility = role === 'owner' ? 'owner' : 'public';
  const discoverability: CommandDiscoverability = role === 'guest' ? 'listed' : 'direct_only';
  const handlerKey: OwnerHandlerKey = options.handler ?? (id as OwnerHandlerKey);
  return {
    id,
    path,
    commandPath: '/' + path.split(' ')[0],
    group,
    syntax: '/w ' + path + (args ? ' ' + args : ''),
    description,
    permissionKey: options.key || id,
    permission,
    visibility,
    discoverability,
    role,
    scope: options.scope ?? ('any' as Scope),
    aliases: options.aliases || [],
    level: options.level || 0,
    needsLlm: !!options.needsLlm,
    example: options.example,
    status: 'active' as const,
    execution: { kind: 'local' as const, handlerKey },
    implementationRefs: [{ path: 'server/bot/ownerCommands.ts', symbol: 'runOwnerCommand' }],
    tags: [group, ...(options.aliases || [])],
  };
}
const personalRoom = { scope: 'group' } as const;
const admin = { scope: 'group', role: 'admin' } as const;
const owner = { role: 'owner' } as const;
const globalOwner = { ...owner, scope: 'global' } as const;

export const OWNER_COMMANDS = [
  cmd('info', 'info', '[玩家名或 p:[完整玩家名或ID]]', '玩家能力画像 · BP50 与 PP+', osu, {
    example: '/w info peppy',
  }),
  cmd('osuBind', 'bind', '<玩家名>', '绑定自己的 osu! 账号', osu, {
    handler: 'osu.bind',
    aliases: ['osu bind'],
    example: '/w bind peppy',
  }),
  cmd('osuClearBind', 'unbind', '[confirm]', '确认后解除自己的绑定', osu, {
    handler: 'osu.clear.bind',
    aliases: ['osu clear bind'],
  }),
  cmd('skillCompare', 'compare', '<玩家A> <玩家B>', '对比两位玩家的 Skill 和 PP+', osu, {
    handler: 'skill',
    key: 'skill',
    aliases: ['skill compare'],
    example: '/w compare p:[Tong Tong] mrekk',
  }),
  cmd(
    'skill',
    'skill',
    'recent [玩家名或 p:[完整玩家名或ID]] | [玩家] <BP名次> | <BID> [+Mods]',
    '近期表现或单图分析',
    osu,
    { example: '/w skill recent · /w skill 3 · /w skill 4288226 +HD' }
  ),
  cmd('osuUpdate', 'update', '[玩家名或 p:[完整玩家名或ID]]', '刷新玩家资料、BP50 和 PP+', osu, {
    handler: 'playerUpdate',
  }),
  cmd('skillFeedback', 'cd', '<BID> [+Mods] <反馈>', '提交谱面分析反馈', osu, {
    aliases: ['feedback'],
    example: '/w feedback 4288226 +HD 低 AR 段的阅读难度偏低',
  }),
  cmd('osuHelp', 'osu help', '', '查看 osu! 指令', osu, { aliases: ['osu'], handler: 'osu.help' }),
  cmd('lv', 'lv', '[@成员]', '聊天等级和实际解锁的功能', personal),
  cmd('top', 'top', '', '本群聊天经验排行', personal, personalRoom),
  cmd('me', 'me', '', 'Pippi 对你的印象 · 本群可见', personal, { ...personalRoom, level: 1, needsLlm: true }),
  cmd('nick', 'nick', '[称呼 | clear]', '查看、修改或清除本群称呼', personal, { ...personalRoom, level: 2 }),
  cmd('style', 'style', '[内容 | clear]', '本群交流偏好', personal, { ...personalRoom, level: 3 }),
  cmd('my', 'my', '', '自己的权限、绑定和解锁进度', personal),
  cmd('status', 'status', '', '本群公开功能和回复限制', room, { ...personalRoom, key: 'roomStatus' }),
  cmd('why', 'why', '', '引用消息查看回复原因', room, { example: '不引用时默认查看你在这里的上一条消息' }),
  cmd('summarize', 'summarize', '[5-99 | 时间段] [话题]', '总结本群消息，可引用起点', room, {
    ...personalRoom,
    needsLlm: true,
    example: '/w summarize 30 · /w summarize 15m 推图 · /w summarize topic 比赛',
  }),
  cmd('summarizeLarge', 'summarize', '100-500 [话题]', '长群聊总结', room, {
    ...admin,
    handler: 'summarize',
    needsLlm: true,
  }),
  cmd('help', 'help', '[分类或指令]', '分类帮助和单项用法', system, { example: '/w help osu · /w help skill' }),
  cmd('ping', 'ping', '', '检查是否在线', system),
  cmd('mode', 'mode', 'silent|mention|light|natural|osu', '设置本群回复模式', room, admin),
  cmd('rate', 'rate', '<1-200>', '本群每小时回复上限', room, admin),
  cmd('cooldown', 'cooldown', '<0-600>', '本群发言冷却秒数', room, admin),
  cmd('profile', 'profile', '@成员', '更新本群画像 · 详情仅本机', room, { ...admin, needsLlm: true }),
  cmd('groupProfileShow', 'group profile show', '', '查看本群画像更新状态', room, admin),
  cmd('groupProfileEdit', 'group profile', 'on|off|update', '本群画像更新开关或立即更新', room, admin),
  cmd('draw', 'draw', 'on|off', '允许或停用本群生图', control, { ...owner, scope: 'group' }),
  cmd('image', 'image', 'on|off', '开启或停用本群随机图', control, { ...owner, scope: 'group' }),
  cmd('groupAdd', 'group add', '[群名]', '在当前群启用 Pippi', control, { ...owner, scope: 'group' }),
  cmd('memberPolicy', 'op', '@成员', '管理员、黑名单和回应策略', control, {
    ...owner,
    scope: 'group',
    aliases: [...Object.keys(memberPolicies).slice(1), ...Object.keys(memberAliases)],
  }),
  cmd('exp', 'exp', '@成员 [add|set 数值 | reset]', '管理成员聊天经验', control, owner),
  cmd('affinity', '好感度', '[@成员或QQ]', '查看好感度，详细关系仅私聊可见', control, {
    ...owner,
    aliases: ['affinity'],
  }),
  cmd('affinityRank', '好感榜', '', '群聊默认本群，私聊默认全局', control, {
    ...owner,
    aliases: ['好感排名', 'affinity-top'],
  }),
  cmd('affinityRankGlobal', '好感榜 全局', '', '私发全局好感榜给所有者', control, {
    ...globalOwner,
    handler: 'affinityRank',
    key: 'affinityRank',
    example: '/w affinity-top global',
  }),
  cmd('whyRequest', 'why', '<请求ID>', '私发请求诊断给所有者', control, {
    ...globalOwner,
    handler: 'why',
  }),
  cmd('ownerDirective', '指令', 'set 名称 内容 | revoke 名称 | list', '管理当前会话长期指令', control, {
    ...owner,
    aliases: ['directive'],
  }),
  cmd('pause', 'pause', '', '暂停全局自动回复', control, globalOwner),
  cmd('resume', 'resume', '', '恢复全局自动回复', control, { ...globalOwner, key: 'pause' }),
  cmd('llm', 'llm', 'on|off', '单独开关全局 LLM', control, globalOwner),
  cmd('modelShow', 'model', '[show|list]', '当前模型与上游列表', control, globalOwner),
  cmd('modelSet', 'model', '<模型名>', '切换全局模型', control, globalOwner),
  cmd('tasks', 'tasks', '', '查看任务，群内隐藏其他会话详情', control, globalOwner),
  cmd('stop', 'stop', '<任务ID>', '中止指定回复', control, globalOwner),
  cmd('health', 'health', '', 'QQ、模型和 osu! 服务状态', control, globalOwner),
  cmd('refresh', 'refresh', '', '启动全局画像重算', control, globalOwner),
  cmd('recalc', 'recalc', '', '全局画像重算进度', control, globalOwner),
  cmd('osuClearCache', 'osu clear cache', '', '清除共享分析缓存', control, {
    ...globalOwner,
    handler: 'osu.clear.cache',
  }),
  cmd('osuClearCooldown', 'osu clear cooldown', '<玩家>', '清除推图冷却', control, {
    ...globalOwner,
    handler: 'osu.clear.cooldown',
  }),
  cmd('osuClearRecommend', 'osu clear recommend', '<玩家>', '清除推图历史', control, {
    ...globalOwner,
    handler: 'osu.clear.recommend',
  }),
];
export type OwnerCommandMeta = (typeof OWNER_COMMANDS)[number];
export const OWNER_COMMANDS_BY_ID: Record<string, OwnerCommandMeta> = Object.fromEntries(
  OWNER_COMMANDS.map((m) => [m.id, m])
);
export const OWNER_PERMISSION_POLICY = Object.fromEntries(
  OWNER_COMMANDS.map((m) => [
    m.permissionKey,
    {
      defaultPermissionRole: m.role,
      permission: m.permission,
      visibility: m.visibility,
      discoverability: m.discoverability,
    },
  ])
);
export const OWNER_DEFAULT_COMMAND_PERMISSIONS: Record<string, string> = Object.fromEntries(
  OWNER_COMMANDS.map((m) => [m.permissionKey, m.role])
);
export const isOwnerOnly = (key: string) => OWNER_DEFAULT_COMMAND_PERMISSIONS[key] === 'owner';

export function normalizeCommandPermissions(saved: Record<string, string> = {}, roles: { id: string }[]) {
  const valid = new Set(roles.map((r) => r.id));
  return Object.fromEntries(
    Object.entries(OWNER_DEFAULT_COMMAND_PERMISSIONS).map(([k, role]) => {
      const value = saved[k] ?? role;
      return [k, role === 'owner' || !valid.has(value) ? 'owner' : value];
    })
  );
}

const paths = new Map<string, OwnerCommandMeta>();
for (const entry of OWNER_COMMANDS) {
  for (const path of [entry.path, ...entry.aliases]) if (!paths.has(path)) paths.set(path, entry);
}
export function matchOwnerCommand(parts: string[]): OwnerCommandMeta | undefined {
  const [head, sub = '', action = ''] = parts.slice(1, 4).map((v) => v.toLowerCase());
  if (head === 'model')
    return OWNER_COMMANDS_BY_ID[!sub || sub === 'show' || sub === 'list' ? 'modelShow' : 'modelSet'];
  if (head === 'why' && sub) return OWNER_COMMANDS_BY_ID.whyRequest;
  if (paths.get(head)?.id === 'affinityRank' && ['全局', 'global'].includes(sub))
    return OWNER_COMMANDS_BY_ID.affinityRankGlobal;
  if (head === 'summarize')
    return OWNER_COMMANDS_BY_ID[
      /^\d+$/.test(sub) && Number(sub) >= 100 && Number(sub) <= 500 ? 'summarizeLarge' : 'summarize'
    ];
  if (head === 'group' && sub === 'profile' && !['show', 'update', 'on', 'off'].includes(action)) return;
  if (head === 'osu' && sub) return paths.get(sub === 'clear' ? 'osu clear ' + action : 'osu ' + sub);
  return paths.get([head, sub, action].join(' ')) || paths.get([head, sub].join(' ')) || paths.get(head);
}

export function parseOwnerCommandText(text: string): { id: string; args: string } | null {
  const parts = text.trim().split(/\s+/);
  if (!['/w', '/wuxin'].includes(parts[0]?.toLowerCase())) return null;
  const match = matchOwnerCommand(parts);
  return match ? { id: match.id, args: parts.slice(2).join(' ') } : null;
}

export function allowedInOsuMode(entry: OwnerCommandMeta, isOwner = false) {
  return (
    (isOwner && entry.scope === 'global') ||
    entry.group === osu ||
    ['mode', 'help', 'groupAdd', 'draw', 'image'].includes(entry.id)
  );
}
