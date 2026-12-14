// Match the Agent archive's account and Owner-only direct message scope.
export function visibleMessage(message, settings) {
  if (message.accountId && String(message.accountId) !== String(settings.selfQq)) return false;
  if (message.type !== 'private' && message.groupId !== 'private') return true;
  const peer = message.peerId || (message.role === 'assistant' ? message.replyToUserId : message.userId);
  return Boolean(peer && settings.ownerQq && String(peer) === String(settings.ownerQq));
}
