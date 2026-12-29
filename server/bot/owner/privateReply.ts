import { readDb } from '../../store.js';
import { messageTrigger, sourceSender } from '../../messageProvenance.js';
import { isSystemOwner } from '../social/state.js';
import { sendForwardText } from '../reply.js';
import type { OwnerCommandResult, OwnerHandlerContext } from './types.js';

/** A group command may request a report containing data from other conversations. */
export async function sendOwnerReport(
  ctx: OwnerHandlerContext,
  title: string,
  body: string,
  forward = false
): Promise<OwnerCommandResult> {
  const { event, sendMessage } = ctx;
  const db = readDb();
  const account = event.accountId || event.raw?.self_id;
  if (!isSystemOwner(db, event) || (account && String(account) !== String(db.settings.selfQq)))
    return { replied: false, reason: '账号已变更', status: 'denied' };
  if (!sendMessage) return { replied: false, reason: title, status: 'ok' };

  const userId = String(db.settings.ownerQq);
  const fromGroup = event.type === 'group';
  // Keep the trigger in provenance only. A private reply must not quote a group message.
  const destination = fromGroup
    ? {
        type: 'private',
        source: event.source,
        userId,
        groupId: 'private',
        accountId: db.settings.selfQq,
        raw: { self_id: db.settings.selfQq },
      }
    : event;
  const deliver = sourceSender(
    sendMessage,
    { module: 'command', operation: 'owner_report' },
    { code: 'owner_report', description: '所有者请求查看' + title, audience: 'specified', addressedTo: [userId] },
    messageTrigger(event)
  );
  try {
    if (forward) await sendForwardText(deliver, destination, title, body);
    else await deliver(destination, body);
  } catch (error) {
    if (!fromGroup) throw error;
    await sendMessage(event, '私聊发送失败，未在群内展示明细。');
    return { replied: true, reason: '所有者私聊发送失败', status: 'error' };
  }
  if (fromGroup) await sendMessage(event, title + '已私发给你。');
  return { replied: true, reason: title, status: 'ok' };
}
