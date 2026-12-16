import { allowedInOsuMode, matchOwnerCommand } from './commands/owner.meta.js';
// Inbound adapter/context helpers: QQ event adaptation, quote/image collection,
// admission preview and small delivery/level-up formatting helpers.
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { readDb } from '../store.js';
import { resolveLocalQuote } from '../messageFacts.js';
import { normalizeMessage, extractImageInputs, extractReplyMessageId, extractAtTargets } from './cleaning.js';
import { looksLikeToolCallMarkup } from '../bots/guard.js';
import { chatAdmissionReason, replyLimitReason } from './social/policy.js';
import { recentVisionImageMessages } from './gate.js';
import { isQqImageHost } from './llm.js';
import { modelSupportsVision } from './prompt.js';

let stickerReplyCapabilityWarningLogged = false;

export function recordStickerReplyCapabilityWarning(error) {
  if (stickerReplyCapabilityWarningLogged) return;
  stickerReplyCapabilityWarningLogged = true;
  console.warn('[sticker] optional model-reply catalogue unavailable; continuing without sticker protocol:', String(error?.message || error).slice(0, 240));
}

export function replyTargetMetadata(event) {
  return {
    replyToMessageId: String(event.messageId || ''),
    replyToUserId: String(event.userId || ''),
    replyToNickname: String(event.nickname || event.userId || ''),
  };
}

export function escapeCqParam(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
    .replace(/,/g, '&#44;');
}

export function toolImageToCq(image) {
  const value = String(image || '').trim();
  if (!value) return '';
  if (/^\[CQ:image,[^\]]+\]$/i.test(value)) return value;

  let source = value;
  const dataUri = value.match(/^data:image\/[^;,]+;base64,(.+)$/is);
  if (dataUri) {
    source = `base64://${dataUri[1].replace(/\s+/g, '')}`;
  } else if (/^[a-zA-Z]:[\\/]/.test(value)) {
    source = pathToFileURL(value).href;
  }

  return `[CQ:image,file=${escapeCqParam(source)}]`;
}

export function toolImageToMediaInput(image) {
  const value = String(image || '').trim();
  // Message history is durable JSON. Never duplicate a large inline/base64
  // image into it; rendered panels normally arrive as a short file URL and QQ
  // images as a short HTTPS URL.
  if (!value || value.length > 16_384 || /^base64:\/\//i.test(value)) return null;
  const parsed = extractImageInputs(value)[0];
  if (parsed) return parsed;
  if (/^(?:https?:|data:image\/)/i.test(value)) {
    return { type: 'image', url: value };
  }
  return { type: 'image', file: value };
}

// ── Level-up phrase generation ──
// Levels are named by pp value (level N = N*100pp). The phrase compares the
// level pp with the player's real osu! pp and teases accordingly; it never
// mentions "level", "title" or "unlock".

/** Missing/invalid data is unknown, while a genuine zero is a valid osu! value. */
export function normalizeRealOsuPp(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

export async function resolveLevelUpRealPp(binding, getUserById, records = []) {
  if (!binding?.id) return null;
  try {
    const user = await getUserById(binding.id, 'osu');
    const pp = normalizeRealOsuPp(user?.statistics?.pp);
    if (pp !== null) return pp;
  } catch { /* Fall back to an existing real-player snapshot, never chat XP. */ }
  const record = records.find((r) => Number(r.osuUserId) === Number(binding.id));
  return normalizeRealOsuPp(record?.pp);
}

export function buildLevelUpPrompt(nickname, oldPp, newPp, realPp, contextLines) {
  const compare = realPp == null
    ? '他的真实 osu! pp 未知（未绑定或查询没有有效数据），不能当作 0，也不能推断实力。'
    : realPp < newPp
      ? `他的真实 osu! pp 只有 ${realPp}pp，低于新等级对应的 ${newPp}pp。`
      : `他的真实 osu! pp 高达 ${realPp}pp，远高于新等级对应的 ${newPp}pp。`;
  return [
    `你是 pippi。群友 ${nickname} 的等级刚提升：${oldPp}pp → ${newPp}pp。`,
    '这里的等级 pp 只是 Wuxin 聊天经验展示名，不是 osu! 成绩；不能拿它评价玩家实力。',
    compare,
    `最近群聊：${contextLines}`,
    '用 pippi 自己的口吻向群友说一句升级短语。说清新的等级 pp，并区分聊天经验和 osu! 成绩。避免贬低玩家，使用自然的措辞。',
  ].join('\n');
}

export function compactDirectToolLead(text, directContent = '') {
  const cleaned = String(text || '')
    // The model writes only a human lead. It must never be able to emit a QQ
    // control segment alongside the system-owned direct payload.
    .replace(/\[CQ:[^\]]+\]/gi, ' ')
    .replace(/\[(?:图片|表情|表情包|视频|文件|语音)\]/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/^```[^\n]*\n?/i, '')
    .replace(/```$/i, '')
    .trim();
  if (!cleaned) return '';
  if (looksLikeToolCallMarkup(cleaned)) return '';

  // Suppress a repeated copy of the host payload. Leave the wording to the model.
  const normalizedCleaned = cleaned.replace(/\s+/g, '');
  const normalizedDirect = String(directContent || '').replace(/\s+/g, '');
  if (normalizedCleaned.length >= 8 && normalizedDirect.startsWith(normalizedCleaned)) {
    return '';
  }
  return cleaned;
}

/** Replies at or below this length are never merged into a forward card. */

// Console preview reports admission; only the social model decides ambient participation.
export async function decideReply({ db, group, userPolicy, text, mentioned, userId, images = [] }) {
  const event = { type: 'group', groupId: String(group?.groupId || ''), userId: String(userId || ''), text, messageId: '', socialDirect: mentioned } as any;
  const preview = { ...db, groups: [group].filter(Boolean), users: [{ ...userPolicy, groupId: event.groupId, userId: event.userId }] };
  const blocked = chatAdmissionReason(preview, event, mentioned) || replyLimitReason(preview, event);
  if (blocked) return { shouldReply: false, reason: blocked };
  if (!mentioned) return { shouldReply: false, pendingAssessment: true, reason: '等待 LLM 根据对话判断参与，不按字数或标点评分' };
  return { shouldReply: true, reason: '有人 @ 或叫到了机器人' };
}

export function oneBotToInternal(event) {
  // Internal event shape used by the bot engine. Keep fields stringified because
  // QQ ids can exceed safe integer habits and are easier to compare as strings.
  let text = normalizeMessage(event.raw_message || event.message);
  let images = extractImageInputs(event.message || event.raw_message);
  const replyMessageId = extractReplyMessageId(event.message || event.raw_message);
  let quotedMessage;
  // NapCat may insert an @ for the quoted author. Only the two explicit
  // quote readers accept it as a prefix, never a setting or policy change.
  if (replyMessageId) {
    const bare=text.replace(/^(?:\[CQ:at,qq=\d+(?:,[^\]]*)?\]\s*)+/, '');
    const [prefix,action]=bare.split(/\s+/,2);
    if (['/w','/wuxin'].includes(prefix.toLowerCase()) && ['why','summarize'].includes(action?.toLowerCase())) text=bare;
  }

  // If the user quoted a message, try to include images from the quoted message.
  // This handles: user replies to an image message and @bots.
  if (replyMessageId) {
    try {
      const db = readDb();
      quotedMessage = resolveLocalQuote(db, { type: event.message_type || 'group',
        groupId: String(event.group_id || 'private'), userId: String(event.user_id || ''), replyMessageId, raw: event });
    } catch { /* DB read failure is non-fatal */ }
  }

  return {
    source: 'onebot',
    receivedAtMs: Date.now(),
    type: event.message_type || 'group',
    messageId: String(event.message_id || crypto.randomUUID()),
    groupId: event.group_id ? String(event.group_id) : 'private',
    userId: String(event.user_id || ''),
    nickname: event.sender?.card || event.sender?.nickname || String(event.user_id || ''),
    text,
    images,
    replyMessageId,
    quotedMessage,
    senderRole: event.sender?.role || 'member',
    atTargets: extractAtTargets(event.message || event.raw_message),
    raw: event
  };
}

export function collectEventVisionImages(event) {
  const all = [
    ...(Array.isArray(event?.images) ? event.images : []),
    ...(Array.isArray(event?.quotedMessage?.images) ? event.quotedMessage.images : []),
  ];
  const seen = new Set();
  return all.filter((image) => {
    const key = String(image?.url || image?.file || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveConversationVisionImages(db, event) {
  return modelSupportsVision(db) ? collectEventVisionImages(event) : [];
}

function recentImageCandidate(db, event) {
  if (!modelSupportsVision(db) || event.replyMessageId || event.quotedMessage || event.images?.length) return null;
  const [message] = recentVisionImageMessages(db, event);
  const url = message?.media?.images?.[0]?.url;
  if (!message?.id || !url || !isQqImageHost(url)) return null;
  const source = new URL(url);
  if (!['http:', 'https:'].includes(source.protocol) || source.username || source.password) return null;
  return { id: message.id, url };
}

// No model-supplied sender, message ID, URL or file path. Recheck visibility
// when called, and only pass pixels to the next model request.
export function recentImageToolForTurn(db, event) {
  const candidate = recentImageCandidate(db, event);
  if (!candidate) return null;
  return {
    tool: {
      type: 'function',
      function: {
        name: 'inspect_recent_image',
        description: '需要回看时，查看当前发言者在本会话近十分钟内最近一次发图的第一张。只供你看，不会转发。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    },
    execute(currentDb, toolCallId: string) {
      const current = recentImageCandidate(currentDb, event);
      if (!current || current.id !== candidate.id || current.url !== candidate.url) {
        return { toolCallId, ok: false, content: '该图片已不可读取。', error: 'image_unavailable' };
      }
      return {
        toolCallId, ok: true, content: '已请求附上当前发言者之前发的图片。只根据实际可见的画面回答。',
        metadata: { visionImages: [{ type: 'image', url: current.url }] },
      };
    },
  };
}

/**
 * The `osu` group mode is a hard ingress boundary, not a reply preference.
 * `/w mode` is the sole non-osu escape hatch so an administrator can leave the
 * mode after enabling it. Natural-language osu! questions are intentionally not
 * accepted because answering them would require the LLM.
 */
export function allowedByOsuCommandOnlyMode(event, quickMatch = null) {
  const text = String(event?.text || '').trim();
  const parts = text.split(/\s+/);
  if (['/w','/wuxin'].includes(parts[0].toLowerCase())) {
    const entry = matchOwnerCommand(parts);
    return entry ? allowedInOsuMode(entry) : parts[1]?.toLowerCase() === 'osu';
  }
  return quickMatch?.def?.kind === 'osu';
}
