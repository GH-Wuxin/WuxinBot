import { readDb, updateDb, nowIso } from '../../store.js';
import {
  getHealth,
  getRecalcProgress,
  startRecalc,
  tickRecalc,
  finishRecalc,
  setBotPaused,
} from '../../health.js';
import { maybeUpdateMemoryProfile } from '../memory.js';
import { activeProfiles, memoryEvent } from '../memoryScope.js';
import { updateGroupProfile } from '../groupProfile.js';
import { updateRelationshipProfile } from '../relationshipProfile.js';
import {
  activeModelName,
  activateModelProfile,
  activeProviderLabel,
  updateProviderSettings,
} from '../../modelConfig.js';
import { sendForwardText } from '../reply.js';
import { abortReplyProcess, currentReplyProcess, listReplyProcesses } from '../replyProcesses.js';
import { playerAnalysisQueueDepth } from '../../bots/playerAnalysisQueue.js';
import { listProviderModels } from '../../modelDirectory.js';
import { localBotStatus } from '../../api/osuRoutes.js';
import { isSystemOwner } from '../social/state.js';
import { runBackgroundTask } from '../../backgroundTasks.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './types.js';

export async function ownerPauseHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const pausing = ctx.command === '/pause';
  updateDb((draft) => {
    draft.settings.globalPaused = pausing;
    setBotPaused(pausing);
    draft.adminActions.push({
      id: crypto.randomUUID(),
      operatorUserId: ctx.event.userId,
      action: `/wuxin ${ctx.command.slice(1)}`,
      targetUserId: 'bot',
      groupId: ctx.event.groupId,
      detail: pausing ? '暂停机器人' : '恢复机器人',
      createdAt: nowIso(),
    });
  });
  const reply = pausing ? '已暂停，不再自动回复。用 /w resume 恢复。' : '已恢复，正常参与群聊。';
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
  return { replied: Boolean(ctx.sendMessage), reason: reply };
}

export async function ownerRefreshHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const state = getRecalcProgress();
  if (state.running) {
    const label = ctx.event.type === 'private' ? '（' + state.label + '）' : '';
    const reply = `正在重算中：${state.done}/${state.total}${label}`;
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
    return { replied: Boolean(ctx.sendMessage), reason: reply };
  }
  const db = readDb();
  const mems = activeProfiles(db).filter((m) => m.pendingIds.length || m.samples.length);
  const gps = (db.groups || []).filter((g) => g.enabled);
  const rels = (db.relationshipProfiles || []).filter((r) => r.enabled !== false);
  const total = mems.length + gps.length + rels.length;
  startRecalc(total, 'QQ端重算');
  // A full recalculation runs for minutes. Awaiting it here held the command's
  // reply (and, before the budget fix, its model budget) for >4 minutes, so the
  // QQ side saw no answer at all. Dispatch it as detached work and report
  // progress through /w recalc.
  void runBackgroundTask('recalc.qq', async () => {
    let pCount = 0,
      gCount = 0,
      rCount = 0;
    let pFailed = 0,
      gFailed = 0,
      rFailed = 0;
    let failure = '';
    try {
      for (const mem of mems) {
        if (getRecalcProgress().stopped) break;
        try {
          const outcome = await maybeUpdateMemoryProfile(memoryEvent(mem), { force: true, kind: 'memory-recalc' });
          if (outcome.ok) pCount++;
          else pFailed++;
        } catch (error) {
          pFailed++;
          console.error(
            '[recalc] memory profile failed:',
            mem.userId,
            String(error?.message || error).slice(0, 200)
          );
        }
        tickRecalc();
      }
      for (const g of gps) {
        if (getRecalcProgress().stopped) break;
        try {
          const r = await updateGroupProfile(readDb(), g.groupId);
          if (r.ok) gCount++;
        } catch (error) {
          gFailed++;
          console.error(
            '[recalc] group profile failed:',
            g.groupId,
            String(error?.message || error).slice(0, 200)
          );
        }
        tickRecalc();
      }
      for (const rp of rels) {
        if (getRecalcProgress().stopped) break;
        try {
          const r = await updateRelationshipProfile(readDb(), rp.groupId, rp.userA, rp.userB);
          if (r?.ok !== false && !r?.skipped) rCount++;
        } catch (error) {
          rFailed++;
          console.error(
            '[recalc] relationship profile failed:',
            rp.groupId,
            String(error?.message || error).slice(0, 200)
          );
        }
        tickRecalc();
      }
    } catch (error) {
      failure = String(error?.message || error).slice(0, 300);
      console.error('[recalc] QQ端重算异常结束:', failure);
    } finally {
      if (getRecalcProgress().running) {
        const failed = pFailed + gFailed + rFailed;
        const summary = failed
          ? `QQ端重算完成：成功 ${pCount + gCount + rCount}/${total}，失败 ${failed}`
          : 'QQ端全部重算完成';
        finishRecalc(getRecalcProgress().stopped ? 'QQ端已停止' : failure ? `QQ端重算失败：${failure}` : summary);
      }
    }
    if (failure) console.error('[recalc] QQ端重算失败:', failure);
  });
  const reply = `已开始全局重算：个人画像 ${mems.length} 份、群画像 ${gps.length} 群、关系画像 ${rels.length} 对。用 /w recalc 查看进度。`;
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
  return { replied: Boolean(ctx.sendMessage), reason: reply };
}

export async function ownerRecalcHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const state = getRecalcProgress();
  if (!state.running) {
    const reply = '当前没有正在进行的重算。';
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
    return { replied: Boolean(ctx.sendMessage), reason: reply };
  }
  const pct = state.total > 0 ? Math.round((state.done / state.total) * 100) : 0;
  const bar = '█'.repeat(pct / 10) + '░'.repeat(10 - pct / 10);
  const label = ctx.event.type === 'private' ? state.label : '全局画像重算';
  const reply = `${label}\n[${bar}] ${pct}%\n${state.done}/${state.total} 已完成`;
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
  return { replied: Boolean(ctx.sendMessage), reason: reply };
}

export async function ownerPingHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const reply = 'pong，我在。';
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reply);
  return { replied: Boolean(ctx.sendMessage), reason: reply };
}

async function respond(ctx: OwnerHandlerContext, text: string, status: OwnerCommandResult['status'] = 'ok') {
  if (ctx.sendMessage) await ctx.sendMessage(ctx.event, text);
  return { replied: !!ctx.sendMessage, reason: status === 'ok' ? '已处理 ' + ctx.command : text, status };
}

export async function ownerModelHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = readDb();
  if (!isSystemOwner(db, ctx.event)) return respond(ctx, '只有所有者可以使用这个指令。', 'denied');
  const arg = ctx.parts[2] || '';
  if (!arg || ctx.subCommand === 'show')
    return respond(ctx, activeProviderLabel(db.settings) + ' · ' + activeModelName(db.settings));
  const result = await listProviderModels(db);
  const models = result.models.map((m) => m.id).filter((id) => id && !id.includes('['));
  const previous = db.settings;
  const latest = readDb();
  if (
    !isSystemOwner(latest, ctx.event) ||
    latest.settings.selfQq !== previous.selfQq ||
    latest.settings.llmProvider !== previous.llmProvider ||
    latest.settings.apiBaseUrl !== previous.apiBaseUrl ||
    activeModelName(latest.settings) !== activeModelName(previous)
  )
    return respond(ctx, '查询期间配置已变化，请重新选择。', 'denied');
  if (!models.length)
    return respond(ctx, '暂时读不到当前接口的模型列表。保留原设置，可在 Desktop 检查接口。', 'error');
  if (ctx.subCommand === 'list') {
    if (ctx.sendMessage) await sendForwardText(ctx.sendMessage, ctx.event, '可选模型', models.join('\n'));
    return { replied: !!ctx.sendMessage, reason: '显示当前接口模型列表' };
  }
  if (!models.includes(arg)) return respond(ctx, '列表里没有这个模型，请用 /w model list 查看。', 'invalid');
  updateDb((draft) => {
    draft.settings =
      draft.settings.llmProvider === 'codex-app-server'
        ? updateProviderSettings(draft.settings, { codexModel: arg })
        : activateModelProfile(draft.settings, arg);
    audit(draft, ctx, 'model', arg);
  });
  return respond(ctx, '已切换模型 ' + arg);
}

function audit(db: any, ctx: OwnerHandlerContext, action: string, detail: string) {
  db.adminActions.push({
    id: crypto.randomUUID(),
    operatorUserId: ctx.event.userId,
    action: '/w ' + action,
    targetUserId: 'bot',
    groupId: ctx.event.groupId,
    detail,
    createdAt: nowIso(),
  });
}

export async function ownerRemoteHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const db = readDb();
  if (!isSystemOwner(db, ctx.event)) return respond(ctx, '只有所有者可以使用这个指令。', 'denied');
  if (ctx.command === '/llm') {
    if (ctx.parts.length !== 3 || !['on', 'off'].includes(ctx.subCommand))
      return respond(ctx, '用法：/w llm on|off', 'invalid');
    updateDb((draft) => {
      draft.settings.llmEnabled = ctx.subCommand === 'on';
      audit(draft, ctx, 'llm', ctx.subCommand);
    });
    return respond(ctx, ctx.subCommand === 'on' ? '全局 LLM 已开启。' : '全局 LLM 已关闭，独立指令保持可用。');
  }
  const currentId = currentReplyProcess()?.id;
  const jobs = listReplyProcesses().filter((job) => !job.aborted && job.id !== currentId);
  if (ctx.command === '/tasks') {
    const rows = jobs.map((job) => {
      const elapsed = Math.floor(job.elapsedMs / 1000) + 's';
      const inGroup = ctx.event.type === 'group';
      if (inGroup && job.groupId !== String(ctx.event.groupId))
        return [job.id, '其他会话', elapsed].join(' · ');
      const room = inGroup
        ? '本群'
        : job.groupId === 'private'
          ? '私聊'
          : db.groups.find((g) => String(g.groupId) === job.groupId)?.name || '群聊';
      return [job.id, room, job.nickname || '成员', job.stage, elapsed].join(' · ').replaceAll('[', '［');
    });
    const text = [
      '玩家分析队列 ' + playerAnalysisQueueDepth(),
      ...(rows.length ? rows : ['暂无进行中的回复']),
    ].join('\n');
    if (ctx.sendMessage) await sendForwardText(ctx.sendMessage, ctx.event, '当前任务', text);
    return { replied: !!ctx.sendMessage, reason: '查看任务' };
  }
  if (ctx.command === '/stop') {
    const id = ctx.parts[2];
    if (ctx.parts.length !== 3 || !jobs.some((j) => j.id === id))
      return respond(ctx, '请用 /w tasks 确认正在运行的任务 ID。', 'invalid');
    const result = abortReplyProcess(id);
    return respond(
      ctx,
      result.ok ? '已中止这轮回复。已提交的外部计算可能继续运行。' : '这轮回复已结束。',
      result.ok ? 'ok' : 'invalid'
    );
  }
  const health = getHealth();
  const bots = await localBotStatus();
  return respond(
    ctx,
    [
      'QQ · ' + (health.onebot.accountOnline && health.onebot.transportConnected ? '在线' : '未确认在线'),
      '全局暂停 · ' + (db.settings.globalPaused ? '是' : '否'),
      'LLM · ' +
        (db.settings.llmEnabled === false ? '关闭' : activeModelName(db.settings)) +
        ' · 近期失败 ' +
        health.llm.recentFailures,
      '本地服务端口',
      ...bots.map((b) => b.id + ' · ' + (b.up ? '可连接' : '未连接')),
      '玩家分析队列 · ' + playerAnalysisQueueDepth(),
    ].join('\n')
  );
}
