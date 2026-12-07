/**
 * 引用图片的归属回归。
 *
 * 事故现象：群友引用了一条 Pippi 自己发的表情包，问"查询你的表情包储量"，
 * 她回"你发这张托腮看书的，我已经给你记成一号藏品了" —— 把自己发的图算到了对方头上。
 *
 * 原因：引用里的图片会被当作本轮的视觉输入，而提示只说"本轮已附带图片给你"，
 * 没说是引用里谁发的。引用块也只写了个 [图片]，不说话人。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describeQuotedMessage, quotedSpeakerLabel, visualCapabilityNotice } from '../server/bot/prompt.ts';
import { recentImageToolForTurn, resolveConversationVisionImages } from '../server/bot/inboundContext.ts';

let failed = 0;
function check(ok, label, detail = '') {
  if (!ok) failed += 1;
  console.log((ok ? '  ok   ' : '  不符 ') + label + (detail ? '   ' + String(detail).slice(0, 120) : ''));
}

const SELF = '3312171148';
const visionDb = { settings: { visionMode: 'on', selfQq: SELF, llmProvider: 'openai-compatible', model: 'whatever' } };
const textDb = { settings: { visionMode: 'off', selfQq: SELF, llmProvider: 'deepseek', model: 'deepseek-chat' } };

// 1. 说话人判定：自己发的（userId 是 bot 或 selfQq）要认成"你自己"
check(quotedSpeakerLabel({ userId: 'bot' }, SELF) === '你自己', 'bot 发的引用认成你自己');
check(quotedSpeakerLabel({ userId: SELF }, SELF) === '你自己', 'selfQq 发的引用认成你自己');
check(quotedSpeakerLabel({ userId: '3117086599', nickname: '[SHK]2369' }, SELF) === '[SHK]2369', '别人发的引用用昵称');

// 2. 引用块要带上说话人和图片张数
const selfQuote = describeQuotedMessage({ userId: SELF, text: 'gimmick 图读不明白', images: [{ url: 'a' }] }, SELF);
check(selfQuote.includes('你自己'), '引用块写明是自己发的', selfQuote);
check(selfQuote.includes('pippi 之前发的'), '引用块标明是 pippi 之前发的', selfQuote);
check(selfQuote.includes('图片 ×1'), '引用块写明有几张图', selfQuote);
check(!selfQuote.includes('QQ:'), '自己发的引用不重复标 QQ 号', selfQuote);

const otherQuote = describeQuotedMessage({ userId: '3117086599', nickname: '[SHK]2369', images: [{ url: 'a' }] }, SELF);
check(otherQuote.includes('[SHK]2369') && otherQuote.includes('QQ:3117086599'), '别人的引用带昵称和 QQ', otherQuote);

const textOnly = describeQuotedMessage({ userId: '1', nickname: 'A', text: '只有文字' }, SELF);
check(!textOnly.includes('图片'), '纯文字引用不写图片', textOnly);

// 3. 视觉提示要区分"本轮自己发的图"和"引用里的图"
const quotedOnly = visualCapabilityNotice(visionDb, {
  text: '查询你的表情包储量',
  images: [],
  quotedMessage: { userId: SELF, nickname: 'Pippi', images: [{ url: 'a' }] },
});
check(quotedOnly.includes('被引用的那条消息'), '引用图片单独说明来源', quotedOnly);
check(quotedOnly.includes('你自己'), '引用图片指明原发送者是自己', quotedOnly);
check(quotedOnly.includes('当前发言者只是引用了它'), '引用图片明确当前发言者只是引用', quotedOnly);
check(quotedOnly.includes('不是当前发言者刚发的'), '明确否掉"你发的"这个归因', quotedOnly);
check(!quotedOnly.startsWith('本轮已附带图片给你'), '不能沿用"本轮已附带图片"那一句', quotedOnly);

// Vision selection is separate from the prompt wording: a quoted image must
// become the model's input, duplicates must collapse, and vision-off must
// select nothing even when the event carries images.
const quotedSelected = resolveConversationVisionImages(
  { settings: { visionMode: 'on', llmProvider: 'openai-compatible', model: 'fixture' } },
  { images: [], quotedMessage: { images: [{ url: 'quoted' }] } },
);
check(quotedSelected.length === 1 && quotedSelected[0].url === 'quoted', '引用图片会被选为视觉输入', JSON.stringify(quotedSelected));
const dedupedSelected = resolveConversationVisionImages(
  { settings: { visionMode: 'on', llmProvider: 'openai-compatible', model: 'fixture' } },
  { images: [{ url: 'same' }], quotedMessage: { images: [{ url: 'same' }] } },
);
check(dedupedSelected.length === 1, '当前消息与引用中的同一张图只选一次', JSON.stringify(dedupedSelected));
const visionOffSelected = resolveConversationVisionImages(
  { settings: { visionMode: 'off', llmProvider: 'openai-compatible', model: 'fixture' } },
  { images: [{ url: 'current' }], quotedMessage: { images: [{ url: 'quoted' }] } },
);
check(visionOffSelected.length === 0, '视觉关闭时不选择任何图片', JSON.stringify(visionOffSelected));

// A follow-up cannot choose its own scope or silently switch to a newer upload.
{
  const event = { type: 'group', groupId: 'a', userId: 'speaker', messageId: 'turn', text: '看看上面的图' };
  const row = {
    id: 'earlier', accountId: 'self', role: 'user', type: 'group', groupId: 'a', userId: 'speaker',
    inContext: true, createdAt: new Date().toISOString(),
    media: { images: [{ url: 'https://gchat.qpic.cn/first', file: 'private' }] },
  };
  const db = { settings: { selfQq: 'self', visionMode: 'on' }, messages: [row] };
  assert.deepEqual(resolveConversationVisionImages(db, event), []);
  const offered = recentImageToolForTurn(db, event);
  assert.deepEqual(offered.tool.function.parameters.properties, {});
  db.messages.push({ ...row, id: 'current', sourceMessageId: event.messageId, media: undefined },
    { ...row, id: 'later', media: { images: [{ url: 'https://gchat.qpic.cn/second' }] } });
  const result = offered.execute(db, 'call');
  assert.deepEqual(result.metadata.visionImages, [{ type: 'image', url: 'https://gchat.qpic.cn/first' }]);
  assert.ok(!result.images && !result.content.includes('qpic.cn'));
  for (const patch of [
    { groupId: 'b' }, { userId: 'other' }, { accountId: 'other' }, { accountId: undefined },
    { type: 'private' }, { role: 'assistant' }, { inContext: false },
    { createdAt: new Date(Date.now() - 11 * 60_000).toISOString() },
    { media: { images: [{ file: 'file:///private.png' }] } },
    { media: { images: [{ url: 'https://qq.com.example.invalid/image' }] } },
  ]) {
    const changed = { ...db, messages: [{ ...row, ...patch }] };
    assert.equal(recentImageToolForTurn(changed, event), null);
    assert.equal(offered.execute(changed, 'call').ok, false);
  }
  assert.equal(recentImageToolForTurn(db, { ...event, replyMessageId: 'missing' }), null);
  assert.equal(recentImageToolForTurn(db, { ...event, images: [{ url: 'current' }] }), null);
  assert.equal(offered.execute({ ...db, settings: { ...db.settings, visionMode: 'off' } }, 'call').ok, false);
  const privateEvent = { ...event, type: 'private', groupId: 'private' };
  const privateDb = { ...db, messages: [{ ...row, type: 'private', groupId: 'private' }] };
  assert.ok(recentImageToolForTurn(privateDb, privateEvent));
  assert.equal(recentImageToolForTurn(privateDb, { ...privateEvent, userId: 'other' }), null);
  console.log('PASS scoped recent image lookup, revalidation and model-only delivery');
}

const ownImage = visualCapabilityNotice(visionDb, { text: '看图', images: [{ url: 'a' }], quotedMessage: undefined });
check(ownImage.includes('本轮已附带图片给你'), '当前消息自己的图仍按原样说明', ownImage);

// 4. 文字模型遇到引用图片：承认看不到，别编
const textOnlyModel = visualCapabilityNotice(textDb, {
  text: '查询你的表情包储量',
  images: [],
  quotedMessage: { userId: SELF, images: [{ url: 'a' }] },
});
check(textOnlyModel.includes('纯文字模型') && textOnlyModel.includes('不要描述'), '文字模型不许描述引用图片', textOnlyModel);

// 5. 接线：提示构建器必须用 describeQuotedMessage，不能退回自己拼字符串
const promptSource = fs.readFileSync(path.join(import.meta.dirname, '..', 'server', 'bot', 'prompt.ts'), 'utf8');
check(promptSource.includes('describeQuotedMessage(event.quotedMessage'), '提示构建器使用统一的引用渲染');
check(!promptSource.includes('【所回复的 QQ 消息｜${quotedSpeaker}】'), '旧的引用渲染已移除');

console.log('');
if (failed) {
  console.log('失败 ' + failed + ' 项');
  process.exit(1);
}
console.log('全部通过：引用图片归属明确，提示不再把图算到说话人头上');
