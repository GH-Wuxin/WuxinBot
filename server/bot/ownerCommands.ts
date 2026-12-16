import { CommandInputError } from './owner/types.js';
// Owner/admin command suite split from server/bot.ts.
// This file is now a thin typed dispatcher. All branch bodies live in
// server/bot/owner/*.ts; routing and permission decisions are in
// server/bot/owner/router.ts and registry.ts.
import { parseCommandMeta, writeCommandLog, setCommandStage } from './commands.js';
import { readDb, updateDb } from '../store.js';
import { getUserPolicy } from './gate.js';
import { POLICY_MAP } from './commands/owner.meta.js';
import { OWNER_HANDLER_REGISTRY } from './owner/registry.js';
import { withSticker } from './stickers/index.js';
import { resolveOwnerRoute } from './owner/router.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './owner/types.js';
import { sourceSender, messageTrigger } from '../messageProvenance.js';

import { commandAudience } from './owner/access.js';

export async function handleOwnerCommand(
  event,
  sendMessage = undefined,
  permissions = { isOwner: false, isAdmin: false }
) {
  const audience = commandAudience(readDb(), event, permissions.isAdmin);
  permissions = audience.permissions;
  if (
    event.type === 'private' &&
    permissions.isOwner &&
    event.text.startsWith('/') &&
    !['/w', '/wuxin', '/help'].includes(event.text.split(/\s+/)[0].toLowerCase())
  ) {
    event = { ...event, text: '/w ' + event.text.slice(1) };
  }
  const meta = parseCommandMeta(event, permissions);
  sendMessage = sourceSender(
    sendMessage,
    { module: 'command_router', operation: meta.command || 'parse_command' },
    { code: 'command_requested', description: '处理当前发言者明确输入的功能指令。', audience: 'requester' },
    messageTrigger(event)
  );
  const startedAt = Date.now();
  setCommandStage(event, 'running');
  try {
    const result = await runOwnerCommand(event, sendMessage, permissions);
    const reason = String(result?.reason || result?.error || '').slice(0, 800);
    const status = result?.status ?? (result?.error ? 'error' : result?.replied ? 'ok' : 'ignored');
    writeCommandLog(event, meta, {
      status,
      reason,
      errorMessage: result?.error ? String(result.error).slice(0, 1200) : '',
      latencyMs: Date.now() - startedAt,
    });
    return result;
  } catch (error) {
    const message = error?.message || String(error);
    const reply = '这次指令没有完成，请稍后再试。';
    const failedSend = sourceSender(
      sendMessage,
      { module: 'command_router', operation: 'failure_notice' },
      { code: 'command_failed', description: '指令处理抛出错误，向请求者反馈执行失败。', audience: 'requester' },
      messageTrigger(event)
    );
    if (failedSend) await failedSend(event, reply);
    updateDb((draft) => {
      draft.usage.errors += 1;
    });
    writeCommandLog(event, meta, {
      status: 'error',
      reason: reply,
      errorName: error?.name || 'Error',
      errorMessage: message,
      errorStack: String(error?.stack || '').slice(0, 2000),
      latencyMs: Date.now() - startedAt,
    });
    return { replied: Boolean(sendMessage), error: message, reason: reply };
  }
}

async function runOwnerCommand(
  event,
  sendMessage,
  permissions = { isOwner: false, isAdmin: false }
): Promise<OwnerCommandResult> {
  const commandDb = readDb();
  const commandUserPolicy = getUserPolicy(commandDb, event.groupId, event.userId);
  const parts = event.text.trim().split(/\s+/);
  const prefix = parts[0].toLowerCase();
  const isWuxinCommand = prefix === '/wuxin' || prefix === '/w';
  const command = isWuxinCommand ? `/${(parts[1] || '').toLowerCase()}` : prefix;
  let subCommand = isWuxinCommand ? (parts[2] || '').toLowerCase() : '';
  let commandArgs = isWuxinCommand ? parts.slice(2).join(' ') : parts.slice(1).join(' ');
  const target = (event.atTargets && event.atTargets[0]) || (isWuxinCommand ? parts[2] : parts[1]);
  const groupId = event.groupId;
  if (command === '/bind') {
    subCommand = 'bind';
    commandArgs = ('bind ' + commandArgs).trim();
  }
  if (command === '/unbind') {
    subCommand = 'clear';
    commandArgs = ('clear bind ' + commandArgs).trim();
  }
  if (command === '/osu' && subCommand) commandArgs = [subCommand, ...parts.slice(3)].join(' ');

  const context: OwnerHandlerContext = {
    event,
    sendMessage,
    permissions,
    parts,
    prefix,
    isWuxinCommand,
    command,
    subCommand,
    commandArgs,
    target,
    groupId,
    commandDb,
    commandUserPolicy,
    policyMap: POLICY_MAP,
  };

  const route = resolveOwnerRoute(context);

  if (route.kind === 'reply') {
    sendMessage = sourceSender(
      sendMessage,
      { module: 'command_router', operation: route.denyStickerId ? 'permission_denied' : 'help_or_usage' },
      {
        code: route.denyStickerId ? 'permission_denied' : 'command_guidance',
        description: route.denyStickerId ? '指令权限检查未通过，发送权限提示。' : '根据指令路由返回帮助或用法。',
        audience: 'requester',
      },
      messageTrigger(event)
    );
    if (route.reply !== undefined && sendMessage) {
      // 只有被显式标成权限拒绝的回复才附图：这个分支同时承载 /help、用法提示等正常回复。
      const text = route.denyStickerId ? withSticker(route.reply, route.denyStickerId) : route.reply;
      await sendMessage(event, text);
    }
    return { replied: route.replied, reason: route.reason, status: route.status };
  }

  const handler = OWNER_HANDLER_REGISTRY[route.handlerKey];
  if (!handler) {
    throw new Error(`owner handler missing: ${route.handlerKey}`);
  }

  context.sendMessage = sourceSender(
    sendMessage,
    { module: 'command', operation: route.handlerKey },
    { code: 'command_handler', description: '执行已匹配的功能指令并返回结果或处理进度。', audience: 'requester' },
    messageTrigger(event)
  );
  try {
    return await handler(context);
  } catch (error) {
    if (!(error instanceof CommandInputError)) throw error;
    const reason = error.message.replaceAll('[CQ:', '［CQ:');
    if (context.sendMessage) await context.sendMessage(event, reason);
    return { replied: !!context.sendMessage, reason, status: 'invalid' };
  }
}
