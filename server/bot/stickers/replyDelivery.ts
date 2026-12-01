/** 把闸门拒绝原因翻译成模型能读懂的一句话。 */
export function stickerFailureReasonText(reason: string): string {
  switch (String(reason || '')) {
    case 'cooldown': return '群里刚刚发过表情包，还在冷却时间里';
    case 'user_cooldown': return '刚刚给这个用户发过表情包';
    case 'duplicate': return '这张表情包最近已经发过一次了';
    case 'hourly_limit': return '这个群这一小时的表情包次数用完了';
    case 'daily_limit': return '这个群今天的表情包次数用完了';
    case 'user_daily_limit': return '这个用户今天收到的表情包已经够多了';
    case 'duplicate_turn': return '这一轮已经给过图了';
    case 'unknown_sticker': return '想发的那张表情包不在图库里';
    case 'group': return '这个群没有开启表情包发送';
    case 'private': return '私聊里不能发表情包';
    case 'mode': return '当前状态不允许发表情包';
    default: return '表情包这一刻没能发出去';
  }
}

export function stickerFailureFallback(input: {
  deliveredText: string;
  confirmedFailure: boolean;
  isLongReply: boolean;
}): string | null {
  if (!input.confirmedFailure || input.isLongReply) return null;
  return String(input.deliveredText || '').trim() || null;
}
