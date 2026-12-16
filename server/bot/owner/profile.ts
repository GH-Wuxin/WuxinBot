import { readDb } from '../../store.js';
import { maybeUpdateMemoryProfile } from '../memory.js';
import { conversationMemory, memoryEvent } from '../memoryScope.js';
import { runBackgroundTask } from '../../backgroundTasks.js';
import type { OwnerHandlerContext, OwnerCommandResult } from './types.js';

// A manual QQ refresh acknowledges the command immediately. Its completion
// contains status only and cannot hold the room's reply queue.
async function queueManualProfile(ctx: OwnerHandlerContext, profile): Promise<OwnerCommandResult> {
  const { event, sendMessage } = ctx;
  const target = memoryEvent(profile);
  const receipt = '画像已排队，处理完会告诉你。';
  if (sendMessage) await sendMessage(event, receipt);
  void runBackgroundTask('memory.manual', async () => {
    const result = await maybeUpdateMemoryProfile(target, {
      force: true,
      kind: 'memory-manual',
    });
    if (!sendMessage || !conversationMemory(readDb(), target)) return;
    await sendMessage(event, result.ok ? '本群画像已更新。' : '画像暂时没有更新，请在管理页查看。');
  });
  return { replied: Boolean(sendMessage), reason: receipt };
}

export async function ownerProfileHandler(ctx: OwnerHandlerContext): Promise<OwnerCommandResult> {
  const target = ctx.target;
  const profile =
    target &&
    ctx.parts.length === 3 &&
    /^\d{4,20}$/.test(target) &&
    conversationMemory(readDb(), ctx.event, target);
  if (!profile) {
    const reason = '用法：/w profile @成员。只能更新本群已有的画像。';
    if (ctx.sendMessage) await ctx.sendMessage(ctx.event, reason);
    return { replied: !!ctx.sendMessage, reason, status: 'invalid' };
  }
  return queueManualProfile(ctx, profile);
}
