import { conversationMemory } from '../memoryScope.js';
// Owner experience/nick/style/me handlers split from server/bot/ownerCommands.ts.
import { readDb, updateDb, nowIso } from '../../store.js';
import { llmWorkAllowed } from '../../llmPolicy.js';
import {
  getExperience,
  getUnlockedFeatures,
  getLevelInfo,
  levelToPp,
  levelFromXp,
  formatXpBar,
  roundDisplayedXp,
} from '../experience.js';
import { extractAtQq, parseTargetAndRest, llmContentFilter } from '../gate.js';
import { sendForwardText } from '../reply.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './types.js';

function memberInGroup(db: any, groupId: unknown, userId: unknown) {
  if (!groupId || !userId) return undefined;
  return (db.users || []).find((user: any) =>
    String(user.groupId) === String(groupId) && String(user.userId) === String(userId)
  );
}

function groupDisplayName(db: any, event: any, userId: string): string {
  const target = String(userId);
  const groupId = String(event.groupId || '');
  if (target === String(event.userId) && String(event.nickname || '').trim()) {
    return String(event.nickname).trim();
  }
  const groupUser = memberInGroup(db, groupId, target);
  if (groupUser?.nickname) return String(groupUser.nickname).trim();
  const recentMessage = [...(db.messages || [])].reverse().find((message: any) =>
    event.type === 'group' && message.type === 'group' && message.inContext !== false &&
    (!message.accountId || message.accountId === String(db.settings.selfQq)) &&
    String(message.groupId) === groupId && String(message.userId) === target && String(message.nickname || '').trim()
  );
  if (recentMessage?.nickname) return String(recentMessage.nickname).trim();
  // A legacy profile's nickname may have been learned in another group.
  return target;
}

export async function ownerLvHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const targetQq = extractAtQq(ctx.subCommand || ctx.parts[2] || '') || ctx.event.userId;
  const exp = getExperience(db, targetQq);
  const nickname = groupDisplayName(db, ctx.event, targetQq);
  const isSelf = String(targetQq) === String(ctx.event.userId);
  const bar = formatXpBar(exp);
  const features = getUnlockedFeatures(exp.level);
  const lines = [`${nickname} 的等级`, bar];
  if (features.length) lines.push('已解锁: ' + features.join(' · '));
  if (exp.level >= 2) {
    const user = memberInGroup(db, ctx.event.groupId, targetQq);
    if (user?.customName) lines.push(`称呼: ${user.customName}`);
  }
  const title = isSelf ? '我的等级' : `${nickname} 的等级`;
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, lines.join('\n'));
  return { replied: Boolean(ctx.sendMessage), reason: title };
}

export async function ownerTopHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const groupId = String(ctx.event.groupId);
  // Collect all users who have experience in this group
  const groupEntries = Object.entries((db.groupExperience as Record<string, any>) || {})
    .filter(([key]) => key.startsWith(groupId + ':'))
    .map(([, v]) => v)
    .sort((a, b) => (b.xpInGroup || 0) - (a.xpInGroup || 0))
    .slice(0, 10);
  if (groupEntries.length === 0) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, '还没有人在本群获得经验。');
    return { replied: Boolean(ctx.sendMessage), reason: '排行榜为空' };
  }
  const lines = ['🏆 群经验排行'];
  for (let i = 0; i < groupEntries.length; i++) {
    const ge = groupEntries[i];
    const exp = getExperience(db, ge.userId);
    const user = (db.users || []).find((u) => String(u.groupId) === groupId && String(u.userId) === String(ge.userId));
    const name = groupDisplayName(db, ctx.event, ge.userId) || user?.customName || ge.userId;
    const currentPp = levelToPp(exp.level);
    const nextPp = levelToPp(exp.level + 1);
    const progress = Math.min(10, Math.max(0, Math.round(((exp.xp - currentPp) / (nextPp - currentPp)) * 10)));
    const bar = '█'.repeat(progress) + '░'.repeat(10 - progress);
    lines.push(`${i + 1}. ${name}  ${roundDisplayedXp(exp.xp)} XP ${bar}（${currentPp}pp）`);
  }
  if (ctx.sendMessage) await sendForwardText(ctx.sendMessage, ctx.event, '群经验排行', lines.join('\n'));
  return { replied: Boolean(ctx.sendMessage), reason: '显示排行榜' };
}

type Preference = 'customName' | 'customStyle';
const pendingReviews = new Map<string, AbortController>();

async function changePreference(
  ctx: OwnerHandlerContext, userId: string, field: Preference, value: string,
): Promise<OwnerCommandResult> {
  const groupId = String(ctx.event.groupId);
  const account = String(ctx.commandDb.settings.selfQq || '');
  const key = JSON.stringify([account, groupId, userId, field]);
  const label = field === 'customName' ? '称呼' : '交互风格';
  const reply = async (text: string, reason = text) => {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, text);
    return { replied: Boolean(ctx.sendMessage), reason };
  };

  // Only the latest submission may take effect. Clearing also invalidates
  // older reviews and remains available when the model is offline.
  pendingReviews.get(key)?.abort();
  const ticket = new AbortController();
  pendingReviews.set(key, ticket);
  try {
    if (value) {
      const review = await llmContentFilter(value, label, ticket.signal);
      if (pendingReviews.get(key) !== ticket) return reply('已有更新的操作，本次设置未生效。');
      if (review.ok === false) return reply(review.reason);
    }
    const saved = updateDb(draft => {
      if (String(draft.settings.selfQq || '') !== account || (value && !llmWorkAllowed(draft))) return false;
      draft.users ||= [];
      const user = memberInGroup(draft, groupId, userId);
      if (user) {
        user[field] = value;
        user.updatedAt = nowIso();
      } else if (value) {
        draft.users.push({
          groupId, userId, nickname: '', policy: 'normal', attentionLevel: 3, allowCommands: false,
          [field]: value, createdAt: nowIso(), updatedAt: nowIso(),
        });
      }
      return true;
    });
    if (!saved) return reply('审核期间设置已变化，本次未生效。请重新提交。');
    if (!value) return reply(field === 'customName' ? '称呼已清除。' : '个人风格已清除。', '清除' + label);
    return field === 'customName'
      ? reply(`称呼已设置为：${value}`, '设置称呼')
      : reply('个人风格已设置。Bot 回复你时会参考这个风格。', '设置风格');
  } finally {
    if (pendingReviews.get(key) === ticket) pendingReviews.delete(key);
  }
}

export async function ownerNickHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const parsedTarget = parseTargetAndRest(ctx.commandArgs, ctx.event, { allowNumeric: false });
  const targetQq = parsedTarget.targetQq;
  const isTargetOther = targetQq && String(targetQq) !== String(ctx.event.userId);

  if (isTargetOther && !ctx.permissions.isOwner && !ctx.permissions.isAdmin) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, '只有管理员可以设置他人的称呼。');
    return { replied: Boolean(ctx.sendMessage), reason: '权限不足' };
  }

  const realTarget = targetQq || ctx.event.userId;
  const exp = getExperience(db, realTarget);
  if (!isTargetOther && exp.level < 2 && !ctx.permissions.isOwner && !ctx.permissions.isAdmin) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, `设置称呼需要达到 200pp 等级（Lv.2）。你当前是 ${levelToPp(exp.level)}pp（Lv.${exp.level}）。`);
    return { replied: Boolean(ctx.sendMessage), reason: '等级不足' };
  }

  // Extract the name (after @mention or after /nick)
  let name = '';
  if (targetQq) {
    name = parsedTarget.rest;
  } else {
    name = ctx.commandArgs.trim();
  }

  if (name === 'clear' || name === '清除') return changePreference(ctx, String(realTarget), 'customName', '');

  if (!name) {
    const user = memberInGroup(db, ctx.event.groupId, realTarget);
    const current = user?.customName;
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, current ? `当前称呼：${current}` : '还未设置称呼。用 /w nick 称呼 来设置。');
    return { replied: Boolean(ctx.sendMessage), reason: '查看称呼' };
  }

  // Content filter: basic safety
  if (name.length > 20 || name.length < 1) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, '称呼长度需要 1-20 个字符。');
    return { replied: Boolean(ctx.sendMessage), reason: '称呼长度不合规' };
  }

  return changePreference(ctx, String(realTarget), 'customName', name);
}

export async function ownerStyleHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const parsedTarget = parseTargetAndRest(ctx.commandArgs, ctx.event, { allowNumeric: false });
  const targetQq = parsedTarget.targetQq;
  const isTargetOther = targetQq && String(targetQq) !== String(ctx.event.userId);

  if (isTargetOther && !ctx.permissions.isOwner && !ctx.permissions.isAdmin) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, '只有管理员可以设置他人的交互风格。');
    return { replied: Boolean(ctx.sendMessage), reason: '权限不足' };
  }

  const realTarget = targetQq || ctx.event.userId;
  const exp = getExperience(db, realTarget);
  if (!isTargetOther && exp.level < 3 && !ctx.permissions.isOwner && !ctx.permissions.isAdmin) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, `设置个人风格需要达到 300pp 等级（Lv.3）。你当前是 ${levelToPp(exp.level)}pp（Lv.${exp.level}）。`);
    return { replied: Boolean(ctx.sendMessage), reason: '等级不足' };
  }

  let content = '';
  if (targetQq) {
    content = parsedTarget.rest;
  } else {
    content = ctx.commandArgs.trim();
  }

  if (content === 'clear' || content === '清除') return changePreference(ctx, String(realTarget), 'customStyle', '');

  if (!content) {
    const user = memberInGroup(db, ctx.event.groupId, realTarget);
    const current = user?.customStyle;
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, current ? `当前个人风格：${current}` : '还未设置个人风格。用 /w style 内容 来设置。');
    return { replied: Boolean(ctx.sendMessage), reason: '查看风格' };
  }

  // Content filter: basic safety
  if (content.length > 200) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, '个人风格长度上限 200 字。');
    return { replied: Boolean(ctx.sendMessage), reason: '风格内容过长' };
  }

  return changePreference(ctx, String(realTarget), 'customStyle', content);
}

export async function ownerMeHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const exp = getExperience(db, ctx.event.userId);
  if (exp.level < 1 && !ctx.permissions.isOwner && !ctx.permissions.isAdmin) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, `查看画像需要达到 100pp 等级（Lv.1）。你当前是 ${levelToPp(exp.level)}pp（Lv.${exp.level}）。`);
    return { replied: Boolean(ctx.sendMessage), reason: '等级不足' };
  }
  const info = getLevelInfo(exp.level);
  const mem = conversationMemory(db, ctx.event);
  if (!mem) {
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, '还没有关于你的画像数据。多聊聊天就有了。');
    return { replied: Boolean(ctx.sendMessage), reason: '无画像' };
  }
  const lines = [
    `📋 Wuxin 眼中的你`,
    `───────────────`,
    mem.summary && `整体：${mem.summary}`,
    mem.traits && `性格：${mem.traits}`,
    mem.speechStyle && `说话：${mem.speechStyle}`,
    mem.behavior && `行为：${mem.behavior}`,
    mem.preferences && `偏好：${mem.preferences}`,
    `───────────────`,
    `${info.emoji} ${info.title} · ${roundDisplayedXp(exp.xp)} XP · 活跃 ${exp.activeDays} 天`,
  ].filter(Boolean);
  if (ctx.sendMessage) await sendForwardText(ctx.sendMessage, ctx.event, '我的画像', lines.join('\n'));
  return { replied: Boolean(ctx.sendMessage), reason: '查看画像' };
}

export async function ownerExpHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = ctx.commandDb;
  const parsedTarget = parseTargetAndRest(ctx.commandArgs, ctx.event);
  const targetQq = parsedTarget.targetQq;
  if (!targetQq) {
    // Show usage
    const usage = '用法：\n/w exp @某人 · 查看经验详情\n/w exp @某人 add <XP> · 增加XP\n/w exp @某人 set <XP> · 设置XP\n/w exp @某人 reset · 重置为0';
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, usage);
    return { replied: Boolean(ctx.sendMessage), reason: 'exp 用法' };
  }
  const exp = getExperience(db, targetQq);
  const user = (db.users || []).find((u) => String(u.groupId) === String(ctx.event.groupId) && String(u.userId) === targetQq);
  const nickname = groupDisplayName(db, ctx.event, targetQq);

  // Parse subcommand after @mention
  const action = parsedTarget.rest.trim().toLowerCase();
  const actionParts = action.split(/\s+/);
  const verb = actionParts[0];
  const amount = Number(actionParts[1]);

  if (verb === 'add' && Number.isFinite(amount) && amount > 0) {
    updateDb((draft) => {
      if (!draft.experience) draft.experience = {};
      const existing = draft.experience[targetQq];
      if (!existing) {
        // Attach an entry that ALREADY carries the final values. Mutating an
        // object after attaching it inside this write proxy loses the mutation,
        // so the first-ever grant for a member silently persisted as xp:0 while
        // the command still reported success.
        const xp = amount;
        const level = levelFromXp(xp);
        draft.experience[targetQq] = {
          xp, level, dailyXp: 0, dailyDate: '', activeDays: 0, streakDays: 0,
          lastMsgDate: '', lastLevelUpAt: level > 0 ? nowIso() : '', lastDecayCheck: '',
        };
        return;
      }
      existing.xp += amount;
      // Re-evaluate level (level N = N*100 XP)
      const newLevel = levelFromXp(existing.xp);
      if (newLevel > existing.level) { existing.level = newLevel; existing.lastLevelUpAt = nowIso(); }
    });
    const newExp = getExperience(readDb(), targetQq);
    const newInfo = getLevelInfo(newExp.level);
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, `已给 ${nickname} 增加 ${amount} XP → ${roundDisplayedXp(newExp.xp)} XP（${newInfo.title}）`);
    return { replied: Boolean(ctx.sendMessage), reason: 'exp add' };
  }

  if (verb === 'set' && Number.isFinite(amount) && amount >= 0) {
    updateDb((draft) => {
      if (!draft.experience) draft.experience = {};
      const existing = draft.experience[targetQq];
      if (!existing) {
        // Same reason as the add branch above: build it complete, then attach.
        draft.experience[targetQq] = {
          xp: amount, level: levelFromXp(amount), dailyXp: 0, dailyDate: '', activeDays: 0,
          streakDays: 0, lastMsgDate: '', lastLevelUpAt: '', lastDecayCheck: '',
        };
        return;
      }
      existing.xp = amount;
      existing.level = levelFromXp(existing.xp);
    });
    const newExp = getExperience(readDb(), targetQq);
    const newInfo = getLevelInfo(newExp.level);
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, `已将 ${nickname} 的 XP 设为 ${amount} → ${newInfo.title}`);
    return { replied: Boolean(ctx.sendMessage), reason: 'exp set' };
  }

  if (verb === 'reset') {
    updateDb((draft) => {
      if (draft.experience) delete draft.experience[targetQq];
      if (draft.groupExperience) {
        for (const key of Object.keys(draft.groupExperience)) {
          if (key.endsWith(':' + targetQq)) delete draft.groupExperience[key];
        }
      }
    });
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, `已重置 ${nickname} 的全部经验数据。`);
    return { replied: Boolean(ctx.sendMessage), reason: 'exp reset' };
  }

  // Default: show info
  const bar = formatXpBar(exp);
  const features = getUnlockedFeatures(exp.level);
  const lines = [`${nickname} 的等级`, bar];
  if (features.length) lines.push('已解锁: ' + features.join(' · '));
  if (user?.customName) lines.push(`称呼: ${user.customName}`);
  if (user?.customStyle) lines.push(`风格: ${user.customStyle.slice(0, 50)}`);
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, lines.join('\n'));
  return { replied: Boolean(ctx.sendMessage), reason: 'exp 查看' };
}
