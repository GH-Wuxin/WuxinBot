import { readDb, updateDb, nowIso } from '../../store.js';
import { getGroup } from '../gate.js';
import { sendCommandCard } from './cards.js';
import { randomImageConfig } from '../randomImages.js';
import { participationStatus } from '../social/policy.js';
import { getGroupProfile, updateGroupProfile, hasGroupProfileContent } from '../groupProfile.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './types.js';

export async function ownerGroupHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const { event, sendMessage, parts, subCommand } = ctx;
  // /w group profile show/update/on/off
  if (subCommand === 'profile') {
    const profileAction = (parts[3] || '').toLowerCase();
    const db = readDb();
    if (profileAction === 'show') {
      const gp = getGroupProfile(db, event.groupId);
      const text = [
        '本群画像 · ' + (gp?.enabled === false ? '停用' : '启用'),
        gp && hasGroupProfileContent(gp) ? '已有画像' : '尚未生成',
        '待整理 ' + (gp?.pendingMessageCount || 0) + ' 条',
        '详细内容仅在 Desktop 展示。',
      ].join('\n');
      if (sendMessage) await sendMessage(event, text);
      return { replied: !!sendMessage, reason: '查看本群画像状态' };
    }
    if (profileAction === 'update') {
      if (sendMessage) await sendMessage(event, '正在生成群聊画像…');
      try {
        const result = await updateGroupProfile(db, event.groupId);
        if (!result.ok) {
          const reply = '群聊画像更新失败，请在 Desktop 查看。';
          if (sendMessage) await sendMessage(event, reply);
          return { replied: Boolean(sendMessage), error: result.error, reason: reply };
        }
        if (sendMessage)
          await sendMessage(
            event,
            `群聊画像已更新（${result.sampleCount}条消息）。用 /w group profile show 查看。`
          );
        return { replied: Boolean(sendMessage), reason: '群聊画像已更新' };
      } catch (error) {
        const reply = '群聊画像更新失败，请在 Desktop 查看。';
        if (sendMessage) await sendMessage(event, reply);
        return { replied: Boolean(sendMessage), error: error.message, reason: reply };
      }
    }
    if (profileAction === 'on' || profileAction === 'off') {
      updateDb((draft) => {
        if (!draft.groupProfiles) draft.groupProfiles = [];
        const gp = draft.groupProfiles.find((p) => String(p.groupId) === String(event.groupId));
        if (gp) gp.enabled = profileAction === 'on';
        else
          draft.groupProfiles.push({
            groupId: String(event.groupId),
            accountId: String(draft.settings.selfQq),
            enabled: profileAction === 'on',
            pendingMessageCount: 0,
            createdAt: nowIso(),
            updatedAt: nowIso(),
          });
      });
      const reply = profileAction === 'on' ? '已启用群聊画像注入。' : '已停用群聊画像注入。';
      if (sendMessage) await sendMessage(event, reply);
      return { replied: Boolean(sendMessage), reason: reply };
    }
    const reply = '用法：/w group profile show|update|on|off';
    if (sendMessage) await sendMessage(event, reply);
    return { replied: Boolean(sendMessage), reason: reply };
  }

  if (subCommand !== 'add') {
    const reply = '用法：/w group add [群名] 或 /w group profile show|update|on|off';
    if (sendMessage) await sendMessage(event, reply);
    return { replied: Boolean(sendMessage), reason: reply };
  }

  if (event.type !== 'group' || !event.groupId || event.groupId === 'private') {
    const reply = '这个指令只能在目标群聊里使用：/wuxin group add [群名]。';
    if (sendMessage) await sendMessage(event, reply);
    return { replied: Boolean(sendMessage), reason: reply };
  }

  const groupName =
    parts.slice(3).join(' ').trim() || event.raw?.group_name || event.groupName || `群聊 ${event.groupId}`;
  updateDb((draft) => {
    const existing = draft.groups.find((entry) => String(entry.groupId) === String(event.groupId));
    if (existing) {
      existing.name = groupName || existing.name || event.groupId;
      existing.enabled = true;
      existing.updatedAt = nowIso();
    } else {
      draft.groups.push({
        groupId: String(event.groupId),
        name: groupName,
        enabled: true,
        mode: 'mention',
        maxPerHour: 20,
        cooldownSec: 30,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
    }
    draft.adminActions.push({
      id: crypto.randomUUID(),
      operatorUserId: event.userId,
      action: '/wuxin group add',
      targetUserId: 'group',
      groupId: event.groupId,
      detail: `添加/启用活跃群聊：${groupName}`,
      createdAt: nowIso(),
    });
  });

  const reply = `已将本群加入活跃群聊：${groupName}（${event.groupId}）。默认只在 @ 时回复，可用 /w mode natural 调整。`;
  if (sendMessage) await sendMessage(event, reply);
  return { replied: Boolean(sendMessage), reason: reply };
}

export async function ownerGroupSettingsHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const { event, sendMessage, parts, command } = ctx;

  const db = readDb();
  const currentGroup = getGroup(db, event.groupId);
  if (!currentGroup) {
    const reply = '这个群还没有添加到白名单配置里。';
    if (sendMessage) await sendMessage(event, reply);
    return { replied: Boolean(sendMessage), reason: reply };
  }

  if (command === '/status') {
    const modeName =
      {
        silent: '静默',
        mention: '只在 @ 时回复',
        light: '轻度参与',
        natural: '自然群友',
        osu: '仅 osu! 指令',
      }[currentGroup.mode] || currentGroup.mode;
    const enabled = db.settings.llmEnabled !== false;
    const participation = participationStatus(db, currentGroup);
    const interactive = enabled && !db.settings.globalPaused && !['silent', 'osu'].includes(participation.mode);
    const on = (v: boolean) => (v ? '开启' : '关闭');
    const rows = [
      ['本群模式', modeName],
      ['LLM', on(enabled)],
      ['全局暂停', on(db.settings.globalPaused)],
      ['自然接话', on(['light', 'natural'].includes(participation.mode))],
      ['生图', on(interactive && currentGroup.pippiDrawEnabled === true)],
      ['随机图片', on(randomImageConfig(db).enabled && currentGroup.randomImageEnabled === true)],
      ['osu! 指令', '本群开放'],
      ['回复上限', currentGroup.maxPerHour + ' 次 / 小时'],
      ['冷却', currentGroup.cooldownSec + ' 秒'],
    ];
    await sendCommandCard(ctx, '本群状态', 'ROOM', rows);
    return { replied: Boolean(sendMessage), reason: '显示群运行参数' };
  }

  const arg = ctx.subCommand;
  const integer = /^\d+$/.test(arg) ? Number(arg) : NaN;
  const ok =
    parts.length === 3 &&
    (command === '/mode'
      ? ['silent', 'mention', 'light', 'natural', 'osu'].includes(arg)
      : command === '/rate'
        ? integer >= 1 && integer <= 200
        : command === '/cooldown'
          ? integer >= 0 && integer <= 600
          : ['on', 'off'].includes(arg));
  if (!ok) {
    const reply = '参数不正确，请用 /w help ' + command.slice(1) + ' 查看用法。';
    if (sendMessage) await sendMessage(event, reply);
    return { replied: !!sendMessage, reason: reply, status: 'invalid' };
  }
  let reply = '';
  updateDb((draft) => {
    const group = draft.groups.find((entry) => String(entry.groupId) === String(event.groupId));
    if (!group) return;
    if (command === '/rate') {
      group.maxPerHour = integer;
      reply = '已设置本群每小时最多回复 ' + integer + ' 次。';
    }
    if (command === '/cooldown') {
      group.cooldownSec = integer;
      reply = '已设置本群发言冷却 ' + integer + ' 秒。';
    }
    if (command === '/mode') {
      group.mode = arg;
      reply =
        arg === 'osu'
          ? '已启用仅 osu! 指令模式，普通消息不会进入 LLM、聊天上下文或画像系统。用 /w mode mention 退出。'
          : '已设置本群回复模式为 ' + arg + '。';
    }
    if (command === '/draw') {
      group.pippiDrawEnabled = arg === 'on';
      reply = '本群生图开关已' + (arg === 'on' ? '开启' : '关闭') + '。';
    }
    if (command === '/image') {
      group.randomImageEnabled = arg === 'on';
      reply = '本群随机图开关已' + (arg === 'on' ? '开启' : '关闭') + '。';
    }
    group.updatedAt = nowIso();
    draft.adminActions.push({
      id: crypto.randomUUID(),
      operatorUserId: event.userId,
      action: `/wuxin ${command.slice(1)}`,
      targetUserId: 'group',
      groupId: event.groupId,
      detail: reply,
      createdAt: nowIso(),
    });
  });

  if (sendMessage) await sendMessage(event, reply || '设置失败，请检查指令格式。');
  return { replied: Boolean(sendMessage), reason: reply || '群运行参数设置失败' };
}
