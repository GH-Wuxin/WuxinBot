// Failure finalization for a conversation turn. This owns the user-visible
// "generation failed" notice and the failure ledger, but not the turn's timer
// cleanup (that stays in the caller's catch/finally boundary).
import crypto from 'node:crypto';
import { nowIso, readDb, updateDb } from '../store.js';
import { recordDecisionError } from '../health.js';
import { currentRequestTraceId, traceEvent } from '../requestTrace.js';
import { LlmDisabledError, LLM_DISABLED_MESSAGE } from '../llmPolicy.js';
import { sourceDetails } from '../messageProvenance.js';
import { generatePippiNotice, sendOptionalNotice } from './notice.js';
import { pickCodeSticker, withSticker } from './stickers/index.js';
import { appendReplyFailure } from './replyFailures.js';
import { classifyLlmFailure, describeLlmFailure } from './llmFailure.js';
import { isReplyProcessAborted } from './replyProcesses.js';
import { socialDeliveryGuard } from './social/runtime.js';

export interface ConversationFailureInput {
  event: any;
  sendMessage?: any;
  decision: any;
  error: any;
  deliveryStarted: boolean;
  modelStageStarted: boolean;
}

export async function recordConversationFailure(input: ConversationFailureInput): Promise<{
  replied: false;
  error: string;
  reason: string;
}> {
  const { event, sendMessage, decision, error, deliveryStarted, modelStageStarted } = input;
  if (error instanceof LlmDisabledError) return { replied: false, error: '', reason: LLM_DISABLED_MESSAGE };
  const failureKind = classifyLlmFailure(error);
  traceEvent(deliveryStarted ? 'SEND' : 'ERROR', deliveryStarted ? 'qq_delivery_failed_or_unknown' : 'reply_generation_failed', { status: 'error', error: String(error) });
  // Once QQ delivery starts, timeout may mean accepted-but-unacknowledged.
  // Do not resend the answer or a contradictory failure notice in that case.
  // Natural group participation is opportunistic. If its model turn fails,
  // do not create a second unsolicited group message just to announce the
  // failure. Direct @mentions explicitly asked for a response and may still
  // receive the existing failure notice.
  const directConversation = event.type === 'private';
  if (modelStageStarted && !deliveryStarted && sendMessage && !isReplyProcessAborted()
    && failureKind === 'other'
    && (event.replyToCurrentMessage === true || directConversation)) {
    const text = await generatePippiNotice(readDb(), {
      kind: 'reply_failed', facts: '本轮查询或回复未完成。原因是' + describeLlmFailure(failureKind) + '。',
      // A failure notice has no conversation history. In particular it must
      // never invent the speaker of a quote or answer a failed query.
      context: '仅说明本次未能完成，请对方稍后重试。不要回答原问题或猜测引用内容。',
    });
    if (text && !isReplyProcessAborted() && !socialDeliveryGuard(readDb(), event)) {
      const noticeSticker = pickCodeSticker('service_down');
      await sendOptionalNotice(() => sendMessage(event,
        noticeSticker ? withSticker(text, noticeSticker.id) : text,
        sourceDetails({module:'conversation',operation:'failure_notice'},
          {code:'generation_failed',description:'本轮查询或生成未完成，由模型向明确请求的发言者说明状态。',audience:'requester'},event)));
    }
  }
  // 只记「回复根本没生成出来」这一种 —— 也就是她压根没开口的那种。发图失败、
  // 权限拒绝、冷却拦截各有自己的结果记录，不进这里。分开是有意的：这样这行字
  // 只能解释她的缺席，没法拿来解释她做过的事，也就堵住了「拿它当理由」。
  if (!deliveryStarted) {
    updateDb((draft) => {
      draft.replyFailures = appendReplyFailure(draft.replyFailures, {
        at: nowIso(),
        groupId: String(event.groupId || ''),
        kind: failureKind,
      });
    });
  }
  recordDecisionError(`回复失败：${String(error?.message || error).slice(0, 500)}`);
  updateDb((draft) => {
    draft.usage.errors += 1;
    draft.usageEvents ||= [];
    draft.usageEvents.push({
      id: crypto.randomUUID(), kind: 'reply-delivery', requestId: currentRequestTraceId(),
      groupId: event.groupId, userId: event.userId,
      status: deliveryStarted ? 'failed_or_unknown' : 'generation_failed',
      accountingExcluded: true, createdAt: nowIso(),
    });
    draft.usageEvents = draft.usageEvents.slice(-5000);
    draft.decisions.push({
      id: crypto.randomUUID(),
      requestId: currentRequestTraceId(),
      messageId: event.messageId,
      groupId: event.groupId,
      userId: event.userId,
      shouldReply: false,
      reason: `调用失败：${error.message}`,
      createdAt: nowIso()
    });
  });
  return { replied: false, error: error.message, reason: decision.reason };
}
