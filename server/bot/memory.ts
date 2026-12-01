// @ts-nocheck -- legacy runtime module; new typed modules remain checked by tsc.
// Long-term memory: sample collection, classification, profile updates.
// Extracted from bot.ts.
import { tokenSaving, savingMemoryThresholds, savingMemoryDue } from './tokenSaving.js';
import { registerPublicFeature } from './features.js';
import { llmWorkAllowed, llmRequestSignal, LlmDisabledError, LLM_DISABLED_MESSAGE } from '../llmPolicy.js';

registerPublicFeature({id:'conversation_memory',description:'按既有设置整理对话记忆和画像，在后台更新；这不是查询他群或他人私聊记录的入口。',trigger:'automatic',visibility:'public',
  state:(db)=>db.settings?.memoryEnabled===true&&llmWorkAllowed(db)?'automatic':'disabled'});
import { readDb, updateDb, nowIso } from '../store.js';
import { applyUsageTotals, usageEventFields } from '../usage.js';
import { recordDecisionError } from '../health.js';
import { hasVisualPlaceholder, textWithoutControlPlaceholders } from './cleaning.js';
import { completeChat, llmProvider, mergeUsage } from './llm.js';
import { trustInteractionBonus } from './trust.js';
import { writeProfileLog, appendProfileLog, newRunId } from './profileLog.js';
import { extractEvidenceFromSample, applyEvidenceToDraft } from './profileV3.js';
import { activeModelName } from '../modelConfig.js';
import { runBackgroundTask } from '../backgroundTasks.js';
import { clearProfileCircuit, profileCircuitBlockReason, tripProfileCircuit } from './profileCircuit.js';

const PROFILE_FIELDS = ['summary', 'traits', 'speechStyle', 'behavior', 'preferences'];
const MEMORY_SWEEP_INTERVAL_MS = 90_000;
// Floor for a profile-update model call. The payload is large and, with a
// high-reasoning Codex model, the old hardcoded 120s was routinely exceeded -
// which set lastProfileStatus=error and made the console's "recalculate
// profile" button return 400. The configured provider timeout now raises the
// floor instead of being overridden by this constant.
const PROFILE_UPDATE_TIMEOUT_FLOOR_MS = 240_000;
function profileUpdateTimeoutMs(settings: any): number {
  const configured = Number(settings?.codexTimeoutMs || 0);
  return Math.max(PROFILE_UPDATE_TIMEOUT_FLOOR_MS, (Number.isFinite(configured) ? configured : 0) + 90_000);
}
const PROFILE_RETRY_BACKOFF_MS = [5, 15, 30, 60].map((minutes) => minutes * 60_000);
const profileUpdatePromises = new Map();
let profileQueueTail = Promise.resolve();
let profileQueueDepth = 0;
let activeProfileUserId = '';
let lastMemorySweepAt = 0;
let profileLlmCircuit = clearProfileCircuit();
const IMAGE_SUMMARY_MAX_QUEUE = 16;
let imageSummaryQueueTail = Promise.resolve();
let imageSummaryQueueDepth = 0;
const imageSummaryInFlight = new Set();
const EMPTY_PROFILE_EXACT = new Set([
  '暂无', '无', '未知', '不明', '没有足够信息', '无法判断', '暂时无法判断', '暂无明显信息',
  '暂无有效信息', '证据不足', '样本不足', '信息不足'
]);

function getGroup(db, groupId) {
  return db.groups.find((group) => String(group.groupId) === String(groupId));
}

function meaningfulProfileText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return Boolean(text && !isEmptyProfileText(text));
}

export function isEmptyProfileText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().replace(/[。.]$/, '');
  if (!text) return true;
  if (EMPTY_PROFILE_EXACT.has(text)) return true;
  if (/^暂无.*?(稳定)?(特征|信息|结论)([，,；;。.\s]|$)/.test(text)) return true;
  if (/^没有.*?(足够|稳定|明显|有效).*(特征|信息|结论|证据)([，,；;。.\s]|$)/.test(text)) return true;
  if (/^(证据|样本|信息)不足([，,；;。.\s]|$)/.test(text)) return true;
  return false;
}

export function hasProfileContent(memory) {
  return Boolean(memory && PROFILE_FIELDS.some((field) => meaningfulProfileText(memory[field])));
}

function profileSnapshot(memory) {
  return PROFILE_FIELDS.map((field) => `${field}:${String(memory?.[field] || '')}`).join('\n');
}

function sampleTime(sample) {
  const time = new Date(sample?.createdAt || 0).getTime();
  return Number.isFinite(time) ? time : 0;
}

function sampleKey(sample) {
  const messageId = sample?.context?.messageId;
  if (messageId) return `msg:${messageId}`;
  return `text:${sample?.createdAt || ''}:${sample?.content || ''}`;
}

function sampleLooseKey(sample) {
  const groupId = sample?.context?.groupId || '';
  const day = String(sample?.createdAt || '').slice(0, 10);
  return `${groupId}:${day}:${String(sample?.content || '').slice(0, 180)}`;
}

function hasRecentProfileAttempt(memory, minutes = 30) {
  const value = memory?.lastProfileAttemptAt || memory?.lastProfiledAt || '';
  const time = new Date(value).getTime();
  return Number.isFinite(time) && Date.now() - time < minutes * 60_000;
}

function profileRetryRemainingMs(memory) {
  const retryAt = new Date(memory?.profileRetryAfter || 0).getTime();
  return Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 0;
}

function profileRetryDelayMs(failureCount) {
  const index = Math.max(0, Math.min(PROFILE_RETRY_BACKOFF_MS.length - 1, Number(failureCount || 1) - 1));
  return PROFILE_RETRY_BACKOFF_MS[index];
}

function profileLlmFingerprint(db) {
  const key = String(db.settings.apiKey || '');
  return [
    db.settings.llmProvider || '',
    db.settings.apiBaseUrl || '',
    activeModelName(db.settings),
    key ? key.slice(-6) : ''
  ].join('|');
}

function isProfileAuthError(error) {
  const status = Number(error?.status || error?.code || 0);
  const message = String(error?.message || error || '');
  return status === 401 || status === 403 || /(401|403|authentication|unauthorized|api key|invalid key|key.*invalid)/i.test(message);
}

// 上游明确表示「没空」时，重试和等待都没有意义 —— 这类失败要立刻放弃。
// 用字面包含判断，不做模式匹配。
const PROFILE_UNAVAILABLE_MARKERS = [
  'at capacity', 'over capacity', 'overloaded', 'rate limit', 'rate-limit',
  'too many requests', 'temporarily unavailable', 'service unavailable',
];

export function isProfileModelUnavailableError(error) {
  const status = Number(error?.status || error?.code || 0);
  if (status === 429 || status === 503 || status === 529) return true;
  const message = String(error?.message || error || '').toLowerCase();
  return PROFILE_UNAVAILABLE_MARKERS.some((marker) => message.includes(marker));
}

export function isProfileTimeoutError(error) {
  const message = String(error?.message || error || '');
  const lower = message.toLowerCase();
  // 'timed out' 中间有空格，只查 'timeout' 会漏掉 —— 线上确实出现过这条
  // （workspace routing discovery timed out）。
  return error?.name === 'AbortError'
    || message.includes('超时')
    || lower.includes('timeout')
    || lower.includes('timed out');
}

/*
 * 哪些失败该打开熔断器。
 *
 * 原先只认 401/403，于是「容量不足」和「调用超时」不会熔断 —— 队列是串行的，
 * 每个任务都要自己等满超时（画像那条是 240 秒起），13 个任务就是将近一小时，
 * 看起来像卡死。上游不可用和超时同样说明当前配置用不了，应当和认证失败一视同仁。
 */
export function isProfileCircuitWorthyError(error) {
  return isProfileAuthError(error)
    || isProfileModelUnavailableError(error)
    || isProfileTimeoutError(error);
}

function profileLlmCircuitReason(db) {
  return profileCircuitBlockReason(profileLlmCircuit, {
    now: Date.now(),
    fingerprint: profileLlmFingerprint(db)
  });
}

function tripProfileLlmCircuit(db, error) {
  profileLlmCircuit = tripProfileCircuit(profileLlmCircuit, {
    now: Date.now(),
    fingerprint: profileLlmFingerprint(db),
    reason: String(error?.message || error || '')
  });
}

function thresholdsForMemory(db, memory) {
  const thresholds = memoryThresholds(db, { level: Number(memory?.importanceLevel || 2) });
  const trustMul = trustInteractionBonus(db, memory?.userId).memoryThresholdMul;
  thresholds.minMessages = Math.max(2, Math.round(thresholds.minMessages * trustMul));
  thresholds.updateEvery = Math.max(2, Math.round(thresholds.updateEvery * trustMul));
  return savingMemoryThresholds(db, thresholds);
}

export function memoryIsDueForProfile(db, memory) {
  if (!memory || memory.enabled === false) return false;
  if (String(memory.userId) === String(db.settings.ownerQq || '')) return false;
  if (String(memory.userId) === String(db.settings.selfQq || '')) return false;
  if (profileRetryRemainingMs(memory) > 0) return false;
  if (memory.lastProfileStatus !== 'error' && hasRecentProfileAttempt(memory, 30)) return false;
  const thresholds = thresholdsForMemory(db, memory);
  const profileMessages = Number(memory.profileMessageCount || 0);
  const pending = Number(memory.pendingCount || 0);
  if (profileMessages < thresholds.minMessages) return false;
  if (tokenSaving(db)) return savingMemoryDue(db, memory, thresholds, hasProfileContent(memory));
  if (!hasProfileContent(memory)) return pending >= 1;
  return pending >= thresholds.updateEvery;
}

export function findDueMemoryProfileTarget(db) {
  const candidates = (db.memories || [])
    .filter((memory) => memoryIsDueForProfile(db, memory))
    .map((memory) => {
      const thresholds = thresholdsForMemory(db, memory);
      const pending = Number(memory.pendingCount || 0);
      return {
        memory,
        thresholds,
        score:
          (hasProfileContent(memory) ? 0 : 1000)
          + pending * 20
          + Number(memory.importanceLevel || 0) * 10
          + Math.min(50, Number(memory.profileMessageCount || 0))
      };
    })
    .sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function historicalSamplesFromMessages(db, memory) {
  const userId = String(memory.userId);
  return (db.messages || [])
    .filter((message) => message.role === 'user' && String(message.userId) === userId)
    .map((message) => {
      const sample = classifyMemorySample(message.content);
      if (!sample.content) return null;
      return {
        content: sample.content,
        type: sample.type,
        usedForProfile: sample.usedForProfile,
        riskLevel: sample.riskLevel || 'normal',
        reason: sample.reason,
        context: {
          groupId: String(message.groupId || ''),
          messageId: message.id,
          mentionedBot: false,
          atTargets: [],
          speakerName: message.nickname || userId,
          nearby: [],
        },
        createdAt: message.createdAt || nowIso(),
        historical: true,
      };
    })
    .filter(Boolean);
}

function collectProfileSamples(db, memory) {
  const samples = [...historicalSamplesFromMessages(db, memory), ...((memory.samples || []))];
  const byKey = new Map();
  const looseToKey = new Map();
  for (const sample of samples) {
    if (!sample?.content) continue;
    const key = sampleKey(sample);
    const looseKey = sampleLooseKey(sample);
    const existingKey = looseToKey.get(looseKey) || key;
    const existing = byKey.get(existingKey);
    const existingContext = existing?.context?.nearby?.length || 0;
    const nextContext = sample?.context?.nearby?.length || 0;
    if (!existing || nextContext > existingContext) {
      if (existingKey !== key) byKey.delete(existingKey);
      byKey.set(key, sample);
      looseToKey.set(looseKey, key);
    }
  }
  return [...byKey.values()].sort((a, b) => sampleTime(a) - sampleTime(b));
}

function selectDiverseSamples(samples, maxCount) {
  const sorted = samples.filter(Boolean).sort((a, b) => sampleTime(a) - sampleTime(b));
  if (sorted.length <= maxCount) return sorted;

  const selected = new Map();
  const byDay = new Map();
  for (const sample of sorted) {
    const day = String(sample.createdAt || '').slice(0, 10) || 'unknown';
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push(sample);
  }

  for (const day of [...byDay.keys()].sort()) {
    for (const sample of byDay.get(day).slice(-3)) {
      selected.set(sampleKey(sample), sample);
      if (selected.size >= maxCount) break;
    }
    if (selected.size >= maxCount) break;
  }

  for (const sample of [...sorted].reverse()) {
    selected.set(sampleKey(sample), sample);
    if (selected.size >= maxCount) break;
  }

  return [...selected.values()].sort((a, b) => sampleTime(a) - sampleTime(b)).slice(-maxCount);
}

function commandRoleLevel(db, roleId) {
  const roles = db.settings.commandRoles || [];
  const role = roles.find((item) => item.id === roleId);
  return Number(role?.level ?? 0);
}

export function memoryImportance(db, userPolicy) {
  if (userPolicy.policy === 'owner') return { level: 0, label: 'owner 不自动记忆', remember: false };
  if (userPolicy.policy === 'blocked') return { level: 0, label: '黑名单不记忆', remember: false };
  const roleLevel = commandRoleLevel(db, userPolicy.commandRoleId || (userPolicy.policy === 'admin' || userPolicy.allowCommands ? 'admin' : 'guest'));
  if (userPolicy.policy === 'admin' || userPolicy.allowCommands || roleLevel >= commandRoleLevel(db, 'admin')) {
    return { level: 5, label: '管理员，高优先级记忆', remember: true };
  }
  if (userPolicy.policy === 'priority') return { level: 4, label: '重点关注，高优先级记忆', remember: true };
  if (userPolicy.policy === 'whitelist' || roleLevel >= 20) return { level: 3, label: '信任/白名单，中高优先级记忆', remember: true };
  if (userPolicy.policy === 'muted') return { level: 1, label: '少回应用户，低优先级记忆', remember: true };
  return { level: 2, label: '普通群友，常规记忆', remember: true };
}

function memoryThresholds(db, importance) {
  const baseMin = Number(db.settings.memoryMinMessages || 8);
  const baseEvery = Number(db.settings.memoryUpdateEvery || 8);
  const level = Number(importance.level || 2);
  return {
    minMessages: Math.max(3, baseMin - Math.max(0, level - 2) * 2 + (level <= 1 ? 4 : 0)),
    updateEvery: Math.max(3, baseEvery - Math.max(0, level - 2) * 2 + (level <= 1 ? 4 : 0)),
    maxSamples: Math.max(12, 14 + level * 6)
  };
}

function compactMemorySample(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function stripNonTextMemoryParts(text) {
  return String(text || '')
    .replace(/\[CQ:reply[^\]]+\]/g, ' ')
    .replace(/\[CQ:at,qq=[^\]]+\]/g, ' ')
    .replace(/\[分享卡片[\s\S]*?\]/g, ' ')
    .replace(/\[(图片|表情|表情包|视频|文件|语音)\]/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function looksLikeMachineOutput(text) {
  const value = String(text || '').trim();
  if (value.length < 900) return false;
  const markdownSignals = (value.match(/(^|\n)\s*(#{1,3}\s+|\d+[.、]\s+|- |\* )/g) || []).length;
  const paragraphCount = value.split(/\n{2,}/).filter(Boolean).length;
  const formalSignals = /免责声明|以下内容|总结如下|综上所述|作为.*模型|无法提供|请注意|步骤如下/.test(value);
  return value.length > 1600 || markdownSignals >= 4 || paragraphCount >= 6 || formalSignals;
}

function looksLikeUnstableBanter(text) {
  const value = String(text || '').trim();
  const compact = value.replace(/\s+/g, '');
  if (!compact) return false;

  const selfDisclosure = /我(喜欢|不喜欢|讨厌|习惯|经常|一般|通常|希望|想要|需要|偏好|雷点|比较|是|不是|会|不会)|以后|记住|别叫我|叫我/.test(value);
  if (selfDisclosure && compact.length > 12) return false;

  const addressesBot = /(你|机器人|bot|wuxin|无心|diaz)/i.test(value);
  const jokeSignals = /逗你|开玩笑|骗你的|别当真|口嗨|随口|测试|test|钓鱼|反串|整活|节目效果|乱说|胡说|瞎说|破防|急了|绷|乐|笑死|典|孝|抽象|逆天/.test(value);
  const insultSignals = /傻逼|弱智|脑残|废物|有病|神经病|恶心|滚|爬|你妈|nm|sb|nt|出生|畜生|蠢|笨|垃圾|阴湿|阴暗|嘴臭|攻击性/.test(value);

  if (/逗你|开玩笑|骗你的|别当真|测试|test/i.test(value)) return true;
  if (compact.length <= 32 && (jokeSignals || insultSignals)) return true;
  if (addressesBot && (jokeSignals || insultSignals) && compact.length <= 80) return true;
  return /(他|她|这人|你|bot|机器人).{0,8}(傻|蠢|弱智|脑残|恶心|垃圾|阴湿|攻击性|嘴臭)/.test(value) && compact.length <= 60;
}

function looksLikeOneOffQuestion(text) {
  const value = String(text || '').trim();
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 42) return false;
  if (/我(喜欢|不喜欢|讨厌|习惯|经常|一般|通常|希望|想要|需要|偏好|雷点|正在|已经|以后)/.test(value)) return false;
  return /(怎么办|怎么弄|怎么搞|如何|有没有|能不能|可以吗|是不是|什么|为啥|为什么|咋办|吗|？|\?)/.test(value);
}

// Independent check: sensitive identity/orientation/psychological-state claims
// that should never enter profile at normal confidence, regardless of banter detection.
function looksLikeSensitiveClaim(text) {
  const value = String(text || '').trim();
  if (!value) return { sensitive: false, thirdParty: false };
  // First-person or self-disclosure
  const firstPerson = /我.{0,4}(抑郁症|焦虑症|双相|精神分裂|人格分裂|心理(有问题|疾病|障碍)|性取向|性倾向|性癖|XP|是同性恋|是双性恋|是跨性别|是变性|有自杀|想自杀|想死|不想活|自残|割腕|吃药自杀)/.test(value);
  // Third-party claims about others — audit only, never use
  const thirdParty = /(他|她|这人|那个人|这人|这货|那货).{0,6}(是同性恋|是双性恋|是跨性别|是变性|有抑郁症|有焦虑症|精神病|神经病|心理(有问题|疾病|障碍|变态)|性取向|性倾向|性癖|XP|搞基|是gay|是les|拉拉)/i.test(value);
  return { sensitive: firstPerson || thirdParty, thirdParty };
}

export function classifyMemorySample(text) {
  const raw = String(text || '').trim();
  if (!raw) return { type: 'media', content: '', usedForProfile: false, riskLevel: 'normal', reason: '空消息不进入画像' };
  if (raw.startsWith('/')) {
    return { type: 'command', content: compactMemorySample(raw), usedForProfile: false, riskLevel: 'normal', reason: '指令不进入画像' };
  }
  if (/\[分享卡片/.test(raw)) {
    return { type: 'card', content: compactMemorySample(raw), usedForProfile: false, riskLevel: 'low-confidence', reason: '分享/转发卡片作为低权重背景，需结合真实发言判断' };
  }
  // Other bots' output: CQ markdown, JSON blobs, bot-style prefixes
  if (/\[CQ:markdown/.test(raw) || /^\[CQ:json/.test(raw) || /^\[CQ:xml/.test(raw)) {
    return { type: 'bot-output', content: compactMemorySample(raw), usedForProfile: false, riskLevel: 'normal', reason: '其他bot的消息不进入画像' };
  }
  const realText = stripNonTextMemoryParts(raw);
  if (!realText && hasVisualPlaceholder(raw)) {
    return { type: 'media', content: compactMemorySample(raw), usedForProfile: false, riskLevel: 'normal', reason: '纯媒体不进入画像' };
  }
  if (!realText) {
    return { type: 'media', content: compactMemorySample(raw), usedForProfile: false, riskLevel: 'normal', reason: '没有可用于画像的真实文本' };
  }
  if (hasVisualPlaceholder(raw)) {
    const selfDisclosureWithImage = /我.{0,12}(喜欢|不喜欢|讨厌|习惯|经常|一般|通常|希望|想要|需要|偏好|雷点|画|做|拍|录|剪|收藏|保存|发这个|发图)|这是我|我的/.test(realText);
    if (!selfDisclosureWithImage && realText.length <= 100) {
      return {
        type: 'media',
        content: compactMemorySample(raw),
        usedForProfile: false,
        riskLevel: 'low-confidence',
        reason: '图片配文不直接进入画像，等待多模态图片摘要低权重处理'
      };
    }
  }
  if (looksLikeMachineOutput(realText)) {
    return { type: 'bot-output', content: compactMemorySample(realText), usedForProfile: false, riskLevel: 'normal', reason: '疑似超长机器生成内容，不进入画像' };
  }
  // Independent sensitive claim check — applies regardless of other filters
  const sensitiveCheck = looksLikeSensitiveClaim(realText);
  if (sensitiveCheck.thirdParty) {
    return { type: 'text', content: compactMemorySample(realText), usedForProfile: false, riskLevel: 'high-risk', reason: '第三人称敏感声明，仅审计不入画像' };
  }
  let baseRisk = 'normal';
  let baseReason = '真实文本，用于画像';
  if (sensitiveCheck.sensitive) {
    baseRisk = 'low-confidence';
    baseReason = '涉及敏感自述，降为低置信观察';
  }
  if (looksLikeUnstableBanter(realText)) {
    const risk = sensitiveCheck.sensitive ? 'high-risk' : 'low-confidence';
    return { type: 'text', content: compactMemorySample(realText), usedForProfile: false, riskLevel: risk, reason: '疑似玩梗/测试/临时情绪' + (sensitiveCheck.sensitive ? '，涉及敏感推断' : '，需多次稳定出现') };
  }
  if (looksLikeOneOffQuestion(realText)) {
    return { type: 'text', content: compactMemorySample(realText), usedForProfile: false, riskLevel: baseRisk !== 'normal' ? baseRisk : 'low-confidence', reason: '疑似一次性提问或假设话题，不单独用于画像' };
  }
  // Too short to be useful for profiling
  const cjkChars = (realText.match(/[一-鿿㐀-䶿]/g) || []).length;
  const meaningfulLen = cjkChars + (realText.replace(/[一-鿿㐀-䶿]/g, '').replace(/\s/g, '').length);
  if (meaningfulLen < 5) {
    return { type: 'text', content: compactMemorySample(realText), usedForProfile: false, riskLevel: 'normal', reason: '文本过短，信息量不足以用于画像' };
  }
  // Normal text but with sensitive claim: keep as low-confidence, still used but with caveat
  if (sensitiveCheck.sensitive) {
    return { type: 'text', content: compactMemorySample(realText), usedForProfile: true, riskLevel: 'low-confidence', reason: baseReason };
  }
  return { type: 'text', content: compactMemorySample(realText), usedForProfile: true, riskLevel: 'normal', reason: '真实文本，用于画像' };
}

function captureContext(db, event) {
  // Messages are append-ordered. Walk backwards and stop after collecting the
  // seven relevant entries instead of filtering the entire retained history
  // for every incoming message.
  const nearby = [];
  const messages = db.messages || [];
  for (let index = messages.length - 1; index >= 0 && nearby.length < 7; index -= 1) {
    const m = messages[index];
    if (String(m.groupId) !== String(event.groupId) || m.inContext === false) continue;
    nearby.push({
      role: m.role,
      userId: String(m.userId),
      nickname: m.nickname || String(m.userId),
      content: textWithoutControlPlaceholders(m.content).slice(0, 120),
      createdAt: m.createdAt,
    });
  }
  nearby.reverse();
  return {
    groupId: String(event.groupId),
    messageId: event.messageId,
    mentionedBot: event.atTargets && event.atTargets.length > 0,
    atTargets: event.atTargets || [],
    speakerName: event.nickname || event.userId,
    nearby,
  };
}

export function recordMemoryObservation(event, userPolicy) {
  const db = readDb();
  if (db.settings.memoryEnabled === false) return { shouldUpdate: false, reason: '长期记忆已关闭' };
  if (event.type === 'group' && !getGroup(db, event.groupId)?.enabled) {
    return { shouldUpdate: false, reason: '未启用群不进入长期记忆' };
  }
  const importance = memoryImportance(db, userPolicy);
  if (!importance.remember) return { shouldUpdate: false, reason: importance.label };
  const sample = classifyMemorySample(event.text);
  if (!sample.content && sample.type === 'text') {
    writeProfileLog({ runId: '', event: 'sample.rejected', userId: String(event.userId), nickname: event.nickname, groupId: String(event.groupId), detail: '空消息不进入长期记忆', meta: { type: sample.type } });
    return { shouldUpdate: false, reason: '空消息不进入长期记忆' };
  }
  let shouldUpdate = false;
  let thresholdLog = null;
  const evidenceClaim = sample.usedForProfile && sample.content
    ? extractEvidenceFromSample(sample.content, String(event.userId), String(event.groupId), event.messageId, true)
    : null;
  const evidenceDay = String(event.createdAt || nowIso()).slice(0, 10);
  updateDb((draft) => {
    appendProfileLog(draft, {
      runId: '',
      event: sample.usedForProfile ? 'sample.accepted' : 'sample.rejected',
      userId: String(event.userId),
      nickname: event.nickname,
      groupId: String(event.groupId),
      detail: sample.reason,
      meta: {
        type: sample.type,
        riskLevel: sample.riskLevel,
        usedForProfile: sample.usedForProfile,
        contentPreview: (sample.content || '').slice(0, 80),
      },
    });
    if (!draft.memories) draft.memories = [];
    let memory = draft.memories.find((entry) => String(entry.userId) === String(event.userId));
    if (!memory) {
      memory = {
        id: crypto.randomUUID(), userId: event.userId, nickname: event.nickname || event.userId,
        enabled: true, importanceLevel: importance.level, importanceLabel: importance.label,
        messageCount: 0, profileMessageCount: 0, pendingCount: 0, groupsSeen: [],
        samples: [], summary: '', traits: '', speechStyle: '', behavior: '', preferences: '',
        manualNotes: '', profilingRule: '', profileMeta: {}, recentDynamics: [], createdAt: nowIso(), updatedAt: nowIso()
      };
      draft.memories.push(memory);
      // The mutation proxy unwraps values inserted into arrays. Re-resolve the
      // attached entry before changing counters/samples below.
      memory = draft.memories.find((entry) => String(entry.userId) === String(event.userId));
    }
    const thresholds = memoryThresholds(draft, importance);
    const trustMul = trustInteractionBonus(draft, event.userId).memoryThresholdMul;
    thresholds.minMessages = Math.max(2, Math.round(thresholds.minMessages * trustMul));
    thresholds.updateEvery = Math.max(2, Math.round(thresholds.updateEvery * trustMul));
    Object.assign(thresholds, savingMemoryThresholds(draft, thresholds));
    memory.nickname = event.nickname || memory.nickname || event.userId;
    memory.enabled = memory.enabled !== false;
    memory.importanceLevel = Math.max(Number(memory.importanceLevel || 0), importance.level);
    memory.importanceLabel = importance.label;
    memory.messageCount = Number(memory.messageCount || 0) + 1;
    memory.profileMessageCount = Number(memory.profileMessageCount || 0);
    if (sample.usedForProfile) {
      memory.profileMessageCount += 1;
      memory.pendingCount = Number(memory.pendingCount || 0) + 1;
    }
    if (!memory.samples) memory.samples = [];
    const context = captureContext(draft, event);
    memory.samples.push({
      content: sample.content, type: sample.type, usedForProfile: sample.usedForProfile,
      media: event.images?.length ? { images: compactMemoryImages(event.images) } : undefined,
      riskLevel: sample.riskLevel || 'normal', reason: sample.reason, context, createdAt: nowIso()
    });
    const sampleRetention = Math.max(thresholds.maxSamples, Number(draft.settings.memorySampleRetain || 120));
    memory.samples = memory.samples.slice(-sampleRetention);
    if (!memory.groupsSeen) memory.groupsSeen = [];
    if (!memory.groupsSeen.includes(String(event.groupId))) memory.groupsSeen.push(String(event.groupId));
    memory.updatedAt = nowIso();

    const needsInitialProfile = !hasProfileContent(memory) && memory.profileMessageCount >= thresholds.minMessages;
    const retryBlockedMs = profileRetryRemainingMs(memory);
    const bootstrapReady = needsInitialProfile
      && memory.pendingCount >= 1
      && (memory.lastProfileStatus === 'error' || !hasRecentProfileAttempt(memory, 30));
    if (!retryBlockedMs && (tokenSaving(draft) ? savingMemoryDue(draft, memory, thresholds, !needsInitialProfile) : memory.profileMessageCount >= thresholds.minMessages && (memory.pendingCount >= thresholds.updateEvery || bootstrapReady))) {
      shouldUpdate = true;
    }
    thresholdLog = {
      minMessages: thresholds.minMessages,
      updateEvery: thresholds.updateEvery,
      profileMessageCount: memory.profileMessageCount,
      pendingCount: memory.pendingCount,
      needsInitialProfile,
      bootstrapReady,
      retryBlockedMs,
      shouldUpdate
    };

    if (evidenceClaim && applyEvidenceToDraft(
      draft,
      String(event.userId),
      evidenceClaim,
      String(event.groupId),
      event.messageId,
      evidenceDay,
    )) {
      appendProfileLog(draft, {
        runId: '',
        event: 'evidence.created',
        userId: String(event.userId),
        groupId: String(event.groupId),
        detail: `[${evidenceClaim.source}/${evidenceClaim.strength}] ${evidenceClaim.claim.slice(0, 80)}`,
        meta: { source: evidenceClaim.source, strength: evidenceClaim.strength },
      });
    }
    appendProfileLog(draft, {
      runId: '',
      event: 'profile.threshold_check',
      userId: String(event.userId),
      nickname: event.nickname,
      groupId: String(event.groupId),
      detail: shouldUpdate
        ? `达到画像更新阈值：${thresholdLog.pendingCount}/${thresholdLog.updateEvery}`
        : `未达到画像更新阈值：消息 ${thresholdLog.profileMessageCount}/${thresholdLog.minMessages}，待更新 ${thresholdLog.pendingCount}/${thresholdLog.updateEvery}`,
      meta: thresholdLog,
    });
  });
  return { shouldUpdate, reason: shouldUpdate ? '达到画像更新阈值' : (memoryImportance(readDb(), userPolicy).label) };
}

function cleanImageSummary(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^图片摘要[:：]\s*/i, '')
    .trim()
    .slice(0, 260);
}

function autoImageMemoryBudget(db, event, policy) {
  const now = Date.now();
  const strict = policy !== 'all';
  const cooldownMs = (strict ? 30 : 10) * 60_000;
  const dailyLimit = strict ? 3 : 8;
  const sameUserImageSummaries = (db.usageEvents || []).filter((item) =>
    item.kind === 'image-memory-summary' &&
    String(item.groupId) === String(event.groupId) &&
    String(item.userId) === String(event.userId)
  );
  const last = sameUserImageSummaries
    .map((item) => new Date(item.createdAt || 0).getTime())
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0] || 0;
  if (last && now - last < cooldownMs) {
    return { ok: false, reason: `纯图片自动摘要冷却中，避免每张图片都调用视觉模型` };
  }
  const day = new Date(now).toISOString().slice(0, 10);
  const todayCount = sameUserImageSummaries.filter((item) =>
    String(item.createdAt || '').slice(0, 10) === day
  ).length;
  if (todayCount >= dailyLimit) {
    return { ok: false, reason: `今日纯图片自动摘要已达上限 ${dailyLimit} 次` };
  }
  return { ok: true, reason: '' };
}

async function processImageMemorySummary(event, userPolicy) {
  const db = readDb();
  if (!llmWorkAllowed(db)) return { ok: false, skipped: true, reason: LLM_DISABLED_MESSAGE };
  if (tokenSaving(db)) return { ok: false, skipped: true, reason: '节能模式暂停自动图片记忆' };
  if (db.settings.memoryEnabled === false) return { ok: false, reason: '长期记忆已关闭' };
  if (!event.images?.length) return { ok: false, reason: '没有图片' };
  if (!canUseVisionForMemory(db)) return { ok: false, reason: '当前模型/供应商不支持视觉记忆' };
  if (event.type === 'group' && !getGroup(db, event.groupId)?.enabled) {
    return { ok: false, reason: '未启用群不进入长期记忆' };
  }
  const importance = memoryImportance(db, userPolicy);
  if (!importance.remember) return { ok: false, reason: importance.label };
  const caption = textWithoutControlPlaceholders(event.text).slice(0, 240);
  const mentionedBot = db.settings.selfQq && (event.atTargets || []).some((qq) => String(qq) === String(db.settings.selfQq));
  const pureImagePolicy = String(db.settings.visionMemoryPureImagePolicy || 'important');
  const pureAutoImage = !caption && !mentionedBot;
  if (pureAutoImage && pureImagePolicy === 'off') {
    return { ok: false, reason: '无配文图片摘要已关闭' };
  }
  if (pureAutoImage && pureImagePolicy !== 'all' && importance.level < 3) {
    return { ok: false, reason: '普通群友无配文图片不自动做视觉摘要，避免成本和画像污染' };
  }
  if (pureAutoImage) {
    const budget = autoImageMemoryBudget(db, event, pureImagePolicy);
    if (!budget.ok) return budget;
  }

  let response;
  try {
    response = await completeChat(db, {
      messages: [
        {
          role: 'system',
          content: `你是图片记忆摘要器。基于用户本轮发送的图片，输出一段中文短摘要。
要求：
1. 只描述图片本身和用户配文能直接支持的内容。
2. 不要推断用户性格、身份、心理状态、取向、疾病、现实关系。
3. 不要把梗图/截图/转发内容当成用户本人观点。
4. 输出 1 句，最多 80 字，不要 markdown。`
        },
        {
          role: 'user',
          content: `发言者：${event.nickname || event.userId}（QQ:${event.userId}）\n用户配文：${caption || '无'}\n请总结图片可见内容，供长期记忆低权重参考。`
        }
      ],
      visionImages: event.images,
      temperature: 0.2,
      maxTokens: 260,
      label: '图片记忆摘要'
    });
  } catch (error) {
    if (error instanceof LlmDisabledError) return { ok: false, skipped: true, reason: LLM_DISABLED_MESSAGE };
    recordDecisionError(`图片记忆摘要失败：${error.message || String(error)}`);
    updateDb((draft) => {
      if (!draft.usage) draft.usage = { totalTokens: 0, promptTokens: 0, completionTokens: 0, requests: 0, replies: 0, errors: 0 };
      draft.usage.errors = Number(draft.usage.errors || 0) + 1;
    });
    return { ok: false, reason: error.message || String(error) };
  }

  const summary = cleanImageSummary(response.text);
  if (!summary || /无法|不能|看不到|未收到|没有图片|图片不可读|传输失败/.test(summary)) {
    return { ok: false, reason: '图片摘要为空或不可用' };
  }

  let shouldUpdate = false;
  updateDb((draft) => {
    if (!draft.memories) draft.memories = [];
    let memory = draft.memories.find((entry) => String(entry.userId) === String(event.userId));
    if (!memory) {
      memory = {
        id: crypto.randomUUID(), userId: event.userId, nickname: event.nickname || event.userId,
        enabled: true, importanceLevel: importance.level, importanceLabel: importance.label,
        messageCount: 0, profileMessageCount: 0, pendingCount: 0, groupsSeen: [],
        samples: [], summary: '', traits: '', speechStyle: '', behavior: '', preferences: '',
        manualNotes: '', profilingRule: '', profileMeta: {}, recentDynamics: [], createdAt: nowIso(), updatedAt: nowIso()
      };
      draft.memories.push(memory);
      // The mutation proxy unwraps values inserted into arrays. Re-resolve the
      // attached entry before changing counters/samples below.
      memory = draft.memories.find((entry) => String(entry.userId) === String(event.userId));
    }
    if ((memory.samples || []).some((sample) => sample.type === 'image-summary' && sample.context?.messageId === event.messageId)) return;

    const thresholds = memoryThresholds(draft, importance);
    const trustMul = trustInteractionBonus(draft, event.userId).memoryThresholdMul;
    thresholds.minMessages = Math.max(2, Math.round(thresholds.minMessages * trustMul));
    thresholds.updateEvery = Math.max(2, Math.round(thresholds.updateEvery * trustMul));
    Object.assign(thresholds, savingMemoryThresholds(draft, thresholds));
    const context = captureContext(draft, event);
    const content = caption
      ? `图片摘要：${summary}；用户配文：${caption}`
      : `图片摘要：${summary}`;

    memory.nickname = event.nickname || memory.nickname || event.userId;
    memory.enabled = memory.enabled !== false;
    memory.importanceLevel = Math.max(Number(memory.importanceLevel || 0), importance.level);
    memory.importanceLabel = importance.label;
    memory.profileMessageCount = Number(memory.profileMessageCount || 0) + 1;
    memory.pendingCount = Number(memory.pendingCount || 0) + 1;
    if (!memory.samples) memory.samples = [];
    memory.samples.push({
      content,
      type: 'image-summary',
      media: { images: compactMemoryImages(event.images) },
      usedForProfile: true,
      riskLevel: 'low-confidence',
      reason: '图片摘要低权重进入画像；必须结合文字或多次稳定主题，不能单独推断人格',
      context,
      createdAt: nowIso()
    });
    const sampleRetention = Math.max(thresholds.maxSamples, Number(draft.settings.memorySampleRetain || 120));
    memory.samples = memory.samples.slice(-sampleRetention);
    if (!memory.groupsSeen) memory.groupsSeen = [];
    if (!memory.groupsSeen.includes(String(event.groupId))) memory.groupsSeen.push(String(event.groupId));
    memory.updatedAt = nowIso();

    if (!draft.usage) draft.usage = { totalTokens: 0, promptTokens: 0, completionTokens: 0, requests: 0, errors: 0 };
    const usage = response.usage || {};
    if (!usage?.accounted) draft.usage.requests += 1;
    applyUsageTotals(draft.usage, usage);
    if (!draft.usageEvents) draft.usageEvents = [];
    draft.usageEvents.push({
      id: crypto.randomUUID(), groupId: event.groupId, userId: event.userId,
      model: response.model || activeModelName(draft.settings),
      provider: response.provider || draft.settings.llmProvider,
      kind: 'image-memory-summary',
      ...usageEventFields(usage),
      createdAt: nowIso()
    });
    draft.usageEvents = draft.usageEvents.slice(-5000);

    const needsInitialProfile = !hasProfileContent(memory) && memory.profileMessageCount >= thresholds.minMessages;
    const bootstrapReady = needsInitialProfile && memory.pendingCount >= 1 && !hasRecentProfileAttempt(memory, 30);
    shouldUpdate = tokenSaving(draft) ? savingMemoryDue(draft, memory, thresholds, !needsInitialProfile) : memory.profileMessageCount >= thresholds.minMessages && (memory.pendingCount >= thresholds.updateEvery || bootstrapReady);
  });

  if (shouldUpdate) {
    void runBackgroundTask('memory.profile-from-image', () => maybeUpdateMemoryProfile(event));
  }
  return { ok: true, shouldUpdate, summary };
}

/**
 * Vision memory is deliberately serialized. The budget check in
 * processImageMemorySummary reads the store before calling the model; allowing
 * several image jobs to pass that check concurrently would overshoot both the
 * configured daily budget and the machine's available resources.
 */
export function maybeRecordImageMemorySummary(event, userPolicy) {
  const db = readDb();
  if (!llmWorkAllowed(db)) return Promise.resolve({ ok: false, skipped: true, reason: LLM_DISABLED_MESSAGE });
  if (tokenSaving(db)) return Promise.resolve({ ok: false, skipped: true, reason: '节能模式暂停自动图片记忆' });
  const messageId = String(event?.messageId || '');
  const inFlightKey = messageId
    ? `${String(event?.groupId || 'private')}:${messageId}`
    : '';
  if (inFlightKey && imageSummaryInFlight.has(inFlightKey)) {
    return Promise.resolve({ ok: false, reason: '同一图片消息的视觉摘要已在处理中' });
  }
  if (imageSummaryQueueDepth >= IMAGE_SUMMARY_MAX_QUEUE) {
    return Promise.resolve({ ok: false, reason: '视觉记忆摘要队列已满，本次图片稍后不再自动摘要' });
  }

  imageSummaryQueueDepth += 1;
  if (inFlightKey) imageSummaryInFlight.add(inFlightKey);
  const run = imageSummaryQueueTail.then(() => processImageMemorySummary(event, userPolicy));
  // Keep later jobs flowing even if an unexpected persistence error escapes the
  // worker. The caller-visible promise still preserves that error result.
  imageSummaryQueueTail = run.then(() => undefined, () => undefined);
  return run.finally(() => {
    imageSummaryQueueDepth = Math.max(0, imageSummaryQueueDepth - 1);
    if (inFlightKey) imageSummaryInFlight.delete(inFlightKey);
  });
}

const STOP_BIGRAMS = new Set([
  '今天','昨天','明天','刚刚','感觉','觉得','好像','应该','可能','已经','还是','不过',
  '这个','那个','什么','怎么','为什么','是不是','有没有','一个','可以','就是','不是',
  '吗','吧','呢','啊','了','的','我','你','他','她','它','们','这','那','很','都','也','就','才',
  '一下','一点','有点','有点','不会','会对','会对','在吗','吗我','我了','了我',
]);

const SPECIAL_TERMS = /cs2|osu|owc|deepseek|v4|api|gpt|bot|npm|node|jsx|css|react|vite|onebot|napcat|qq/gi;
const SPECIAL_TERMS_NG = /cs2|osu|owc|deepseek|v4|api|gpt|bot|npm|node|jsx|css|react|vite|onebot|napcat|qq/i;

function tokenizeCJK(text) {
  const tokens = [];
  const lowered = text.toLowerCase();
  // Extract special terms (game names, tech terms) — higher weight
  const specials = lowered.match(SPECIAL_TERMS) || [];
  tokens.push(...specials);
  // Extract other Latin/ASCII words (skip if already captured as special)
  const latinWords = lowered.match(/[a-zA-Z0-9]{2,}/g) || [];
  for (const w of latinWords) { if (!specials.includes(w)) tokens.push(w); }
  // Extract CJK bigrams, filter stop words
  const cjk = lowered.replace(/[a-zA-Z0-9\s,，。！？!?:：;；""''【】\[\]()（）\/\\@#\$%^&*+=~`|<>{}0-9]+/g, '');
  for (let i = 0; i < cjk.length - 1; i++) {
    const bg = cjk.slice(i, i + 2);
    if (!STOP_BIGRAMS.has(bg)) tokens.push(bg);
  }
  return tokens;
}

export function clusterSamplesByTopic(samples) {
  const clusters = [];
  for (const s of samples) {
    const text = String(s.content || '').toLowerCase();
    const tokens = tokenizeCJK(text);
    let matched = false;
    for (const c of clusters) {
      const tokenSet = new Set(tokens);
      const clusterSet = new Set(c.keywords);
      const intersection = [...tokenSet].filter((t) => clusterSet.has(t));
      const union = new Set([...tokenSet, ...clusterSet]);
      const jaccard = union.size > 0 ? intersection.length / union.size : 0;
      const hasSpecial = intersection.some((t) => SPECIAL_TERMS_NG.test(t));
      // Match: 2+ tokens overlap OR special term match OR Jaccard >= 0.25
      if (intersection.length >= 2 || hasSpecial || jaccard >= 0.25) {
        c.samples.push(s);
        for (const t of tokens) { if (!c.keywords.includes(t)) c.keywords.push(t); }
        c.keywords = c.keywords.slice(0, 12);
        matched = true; break;
      }
    }
    if (!matched) {
      clusters.push({ keywords: [...new Set(tokens)].slice(0, 8), samples: [s] });
    }
  }
  return clusters;
}

export function computeTopicWeights(clusters) {
  const weights = [];
  for (const c of clusters) {
    const sampleCount = c.samples.length;
    const uniqueDays = new Set(c.samples.map((s) => (s.createdAt || '').slice(0, 10))).size;
    const uniqueGroups = new Set(c.samples.map((s) => s.context?.groupId || 'unknown')).size;
    // Cross-day (>=2 days) = long-term candidate. Cross-group alone = bonus, not enough.
    const isCrossSession = uniqueDays >= 2;
    const crossGroupBonus = uniqueGroups >= 2 ? 0.15 : 0;
    const weight = Math.min(1, (isCrossSession ? sampleCount * 0.3 : sampleCount * 0.08) + crossGroupBonus);
    weights.push({ cluster: c, sampleCount, uniqueDays, uniqueGroups, isCrossSession, weight });
  }
  return weights;
}

export function formatMemorySampleBlocks(memory, promptSamples) {
  return promptSamples.map((s, i) => {
    const ctx = s.context;
    let block = `[样本 #${i + 1}]\n目标发言者：${memory.nickname || memory.userId}（QQ:${memory.userId}）\n目标本人内容：${s.content}`;
    block += `\n样本类型：${s.type || 'text'}`;
    if (ctx && ctx.nearby && ctx.nearby.length > 0) {
      block += '\n附近对话（只帮助理解语境；不是目标本人的画像证据，也不能算作独立样本）：';
      for (const m of ctx.nearby.slice(-5)) {
        const who = m.role === 'assistant' ? 'Wuxin' : (m.nickname || m.userId);
        const ownership = String(m.userId) === String(memory.userId) ? '目标本人附近发言' : '其他说话人';
        block += `\n  - [${ownership}] ${who}（QQ:${m.userId || 'bot'}）：${m.content}`;
      }
    }
    if (ctx) {
      block += `\n@了谁：${ctx.atTargets.length ? ctx.atTargets.join(',') : '无'}`;
      block += `\n是否@了bot：${ctx.mentionedBot ? '是' : '否'}`;
    }
    block += `\n当前风险等级：${s.riskLevel || 'normal'}`;
    block += `\n当前分类理由：${s.reason}`;
    return block;
  }).join('\n\n');
}

export async function updateMemoryProfile(db, memory, options = {}) {
  const signal = llmRequestSignal(db, options.signal);
  signal.throwIfAborted();
  const runId = options.runId || newRunId();
  const sourceSamples = collectProfileSamples(db, memory);
  const usedSamples = selectDiverseSamples(sourceSamples.filter((s) => s.usedForProfile && s.content), 48);
  writeProfileLog({ runId, event: 'profile.run_started', userId: String(memory.userId), nickname: memory.nickname, detail: `样本 ${usedSamples.length} 条，源 ${sourceSamples.length} 条`, meta: { sampleCount: usedSamples.length, sourceCount: sourceSamples.length } });
  const weakSamples = selectDiverseSamples(sourceSamples.filter((s) => !s.usedForProfile && s.content && s.type === 'card'), 8);
  const cardText = weakSamples.slice(-8).map((s) => s.content).join('\n');
  const sampleDayCount = new Set(usedSamples.map((s) => String(s.createdAt || '').slice(0, 10)).filter(Boolean)).size;
  const sampleGroupCount = new Set(usedSamples.map((s) => s.context?.groupId).filter(Boolean)).size;

  // V2 anti-recency gating
  const useV2 = db.settings.profileAntiRecencyV2 === true;

  // Topic clustering for anti-recency pollution (V2 only)
  const clusters = useV2 ? clusterSamplesByTopic(usedSamples) : [];
  const topicWeights = useV2 ? computeTopicWeights(clusters) : [];
  const recentDynamicsBlock = topicWeights.filter((tw) => !tw.isCrossSession && tw.sampleCount >= 2).map((tw) => {
    const keywords = tw.cluster.keywords.slice(0, 4).join(',');
    return `短期话题(${keywords}): ${tw.sampleCount}条/${tw.uniqueDays}天 · 权重${Math.round(tw.weight * 100)}% · 仅单场景，不应写入长期画像`;
  }).join('\n');
  const longTermBlock = topicWeights.filter((tw) => tw.isCrossSession).map((tw) => {
    const keywords = tw.cluster.keywords.slice(0, 4).join(',');
    return `长期候选(${keywords}): ${tw.sampleCount}条/${tw.uniqueDays}天/${tw.uniqueGroups}群`;
  }).join('\n');

  // Format samples as context blocks instead of isolated lines
  const promptSamples = selectDiverseSamples(usedSamples, tokenSaving(db) ? 16 : 24);
  const sampleBlocks = formatMemorySampleBlocks(memory, promptSamples).slice(0, tokenSaving(db) ? 6000 : undefined);

  // Check if old profile was generated without context awareness (legacy)
  const hasContextSamples = usedSamples.some((s) => s.context && s.context.nearby && s.context.nearby.length > 0);
  const hasProfileMeta = memory.profileMeta && Object.keys(memory.profileMeta).length > 0;
  const isLegacyProfile = !hasContextSamples || !hasProfileMeta;

  const existing = [
    memory.summary && `整体：${memory.summary}`,
    memory.traits && `性格：${memory.traits}`,
    memory.speechStyle && `说话：${memory.speechStyle}`,
    memory.behavior && `行为：${memory.behavior}`,
    memory.preferences && `偏好：${memory.preferences}`,
    memory.manualNotes && `备注：${memory.manualNotes}`
  ].filter(Boolean).join('\n');
  let response;
  try {
    response = await completeChat(db, {
      messages: [
        { role: 'system', content: `你是群友画像更新器。根据发言样本更新画像。输出 patch 模式 JSON，不要整份重写。

输出格式（纯JSON，无markdown包裹）：
{
  "longTermUpdates": {"summary":"...","traits":"...","speechStyle":"...","behavior":"...","preferences":"..."},
  "recentDynamicsUpdates": [{"topic":"...","summary":"...","confidence":0.5}],
  "preserveExisting": ["summary","traits","speechStyle","behavior","preferences"],
  "removeOrDowngrade": [{"field":"preferences","topic":"CS2","phrase":"对CS2抱有极大兴趣","reason":"单场景高频，降为近期动态","groups":["群号"]}],
  "confidence": {"traits":0.5,"speechStyle":0.5,"behavior":0.5,"preferences":0.5}
}

规则：
1. 长期画像(longTermUpdates)只写跨时间(>=2天)或跨群、多次独立证据支持的稳定特征。单日/单场景高频话题不能写入长期画像。
1.1 如果已有长期画像为空，且样本统计显示真实文本跨越>=2天或>=12条，请至少给出中性、保守的 summary/behavior/speechStyle；不要只返回空对象或 preserveExisting。
2. 短期高频话题(昨晚多聊/今天多聊了某话题)只能写入 recentDynamicsUpdates，不能覆盖长期画像。
3. preserveExisting 列出应保留的旧画像字段（默认全部保留，只删有冲突的）。
4. removeOrDowngrade 列出应降级或移除的字段及原因。
5. 绝对化措辞（极大兴趣/非常热爱/核心爱好）一律降级为中性表述，除非证据跨时间稳定。
6. 同一晚、同一话题的多条消息合并计算，不能线性放大。
7. 禁止侮辱性标签。禁止推断身份/取向/心理状态。
8. image-summary 是用户发图后的视觉摘要，只能作为低权重兴趣/话题背景；不能单独据此推断性格、身份、心理状态或现实关系。只有图片摘要与用户真实文本或跨天多图主题互相支持时，才能写入长期画像。
9. 每个样本中只有“目标本人内容”属于被画像的 QQ。“附近对话”无论是谁说的都只用于消歧，绝不能把其他说话人的经历、成绩、偏好、观点或第一人称陈述写进目标画像，也不能把附近对话重复计算为独立证据。
${isLegacyProfile ? '- 旧版画像缺上下文，与上下文样本一致的保留，单薄矛盾的覆盖。' : ''}
${memory.profilingRule ? `- 【硬性约束】${memory.profilingRule}` : ''}` },
        { role: 'user', content: `QQ号：${memory.userId}\n昵称：${memory.nickname || memory.userId}\n\n样本统计：真实文本 ${usedSamples.length} 条，覆盖 ${sampleDayCount} 天 / ${sampleGroupCount} 个群。提示：统计来自长期历史与最近上下文混合取样，不只是最近几十条。\n\n已有长期画像：\n${existing}${useV2 ? `\n已有近期动态：\n${JSON.stringify((memory.recentDynamics || []).slice(-5).map((d) => d.topic + ': ' + d.summary))}\n\n话题聚类分析：\n${longTermBlock || '无跨场景长期候选'}\n${recentDynamicsBlock || '无短期高频话题'}` : ''}\n\n样本与上下文：\n${sampleBlocks}\n\n低权重背景：\n${cardText}` }
      ],
      temperature: 0.2, maxTokens: 1000, timeoutMs: profileUpdateTimeoutMs(db?.settings), label: '画像更新', signal
    });
  } catch (error) {
    if (!(error instanceof LlmDisabledError)) error.profileRunId = runId;
    throw error;
  }
  writeProfileLog({ runId, event: 'profile.llm_result', userId: String(memory.userId), nickname: memory.nickname, detail: `tokens ${response.usage?.total_tokens || 0}`, meta: { usage: response.usage, outputPreview: (response.text || '').slice(0, 200) } });
  try {
    return { profile: parseProfileJson(response.text || '{}'), usage: response.usage || {}, model: response.model, provider: response.provider, runId };
  } catch (firstError) {
    if (tokenSaving(db)) { firstError.profileRunId = runId; throw firstError; }
    try {
      const retry = await completeChat(db, {
        messages: [
          { role: 'system', content: `你是 JSON 修复器。只把输入修复为合法 JSON，不新增画像结论，不输出 markdown。
必须输出对象，结构：
{"longTermUpdates":{},"recentDynamicsUpdates":[],"preserveExisting":[],"removeOrDowngrade":[],"confidence":{}}
如果原文无法修复，输出上述空对象。` },
          { role: 'user', content: `上一轮画像 JSON 解析失败：${firstError.message}\n\n原始输出：\n${String(response.text || '').slice(0, 6000)}` }
        ],
        temperature: 0,
        maxTokens: 1200,
        timeoutMs: profileUpdateTimeoutMs(db?.settings),
        label: '画像JSON修复', signal
      });
      return {
        profile: parseProfileJson(retry.text || '{}'),
        usage: mergeUsage(response.usage || {}, retry.usage || {}),
        model: retry.model || response.model,
        provider: retry.provider || response.provider,
        runId
      };
    } catch (error) {
      if (!(error instanceof LlmDisabledError)) error.profileRunId = runId;
      throw error;
    }
  }
}

function canUseVisionForMemory(db) {
  if (db.settings.visionMemoryEnabled === false) return false;
  const provider = llmProvider(db);
  const mode = String(db.settings.visionMode || 'auto').toLowerCase();
  if (mode === 'off') return false;
  if (mode === 'on') return true;
  if (provider === 'codex-app-server') return true;
  if (provider === 'deepseek') return false;
  const probe = [
    db.settings.llmProvider,
    db.settings.apiBaseUrl,
    activeModelName(db.settings),
    db.settings.customModel
  ].filter(Boolean).join(' ').toLowerCase();
  return /(mimo|vision|visual|multimodal|multi-modal|omni|gpt-4o|qwen[-_\s]?.*vl|glm[-_\s]?.*4v|yi[-_\s]?.*vision|(?:^|[-_\s])vl(?:$|[-_\s]))/i.test(probe);
}

function compactMemoryImages(images = []) {
  return images.slice(0, 4).map((image) => ({
    type: 'image',
    url: String(image.url || '').startsWith('data:') ? '' : String(image.url || '').slice(0, 600),
    file: String(image.file || '').slice(0, 600)
  })).filter((image) => image.url || image.file);
}

function stripJsonFence(raw) {
  return String(raw || '')
    .replace(/^\s*```json\s*/i, '')
    .replace(/^\s*```\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

function extractJsonObject(text) {
  const value = stripJsonFence(text);
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start >= 0 && end > start) return value.slice(start, end + 1);
  return value;
}

function repairJsonText(text) {
  let value = extractJsonObject(text);
  value = value
    .replace(/,\s*}/g, '}')
    .replace(/,\s*]/g, ']')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");

  const bracketOpens = (value.match(/\[/g) || []).length;
  const bracketCloses = (value.match(/]/g) || []).length;
  if (bracketOpens > bracketCloses) value += ']'.repeat(bracketOpens - bracketCloses);

  const opens = (value.match(/{/g) || []).length;
  const closes = (value.match(/}/g) || []).length;
  if (opens > closes) value += '}'.repeat(opens - closes);
  return value;
}

function parseProfileJson(raw) {
  const attempts = [
    stripJsonFence(raw),
    extractJsonObject(raw),
    repairJsonText(raw),
  ];
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('画像 JSON 解析失败');
}

function flattenProfileValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.slice(0, 360);
  if (typeof value === 'object') {
    // LLM sometimes returns { "性格": "xxx" } instead of a plain string
    return Object.values(value).map((v) => String(v || '')).join('；').slice(0, 360);
  }
  return String(value).slice(0, 360);
}

function normalizeProfileValue(value, previous = '') {
  let text = flattenProfileValue(value).replace(/\s+/g, ' ').trim();
  if (!text) return previous || '';
  if (isEmptyProfileText(text)) return meaningfulProfileText(previous) ? previous : '';

  const originalText = text;
  const severeTerms = /傻逼|弱智|脑残|废物|垃圾|恶心|有病|神经病|变态|低素质|畜生|出生|不正常|病态/i;
  const unsafeTerms = /傻逼|弱智|脑残|废物|垃圾|恶心|有病|神经病|变态|阴暗|阴湿|嘴臭|攻击性|低素质|畜生|出生|阴阳怪气|不正常|病态/i;
  if (!unsafeTerms.test(text)) return text;

  text = text
    .replace(/嘴臭|爱骂人|骂人多/g, '表达比较直接')
    .replace(/攻击性(很强|较强|偏强|强)?/g, '表达有时偏强烈')
    .replace(/阴暗|阴湿/g, '偶尔使用自嘲或玩梗表达')
    .replace(/阴阳怪气/g, '表达带玩笑或讽刺色彩')
    .replace(/傻逼|弱智|脑残|废物|垃圾|恶心|有病|神经病|变态|低素质|畜生|出生|不正常|病态/gi, '')
    .replace(/[，,、；;]\s*[，,、；;]+/g, '；')
    .replace(/^[，,、；;\s]+|[，,、；;\s]+$/g, '')
    .trim();

  if (severeTerms.test(originalText) && (text.length < 10 || /这个人(又|很|比较)?$/.test(text) || /又$/.test(text))) {
    return previous || '';
  }
  if (!text || unsafeTerms.test(text)) return previous || '';
  return text.slice(0, 360);
}

export function applyProfileUpdate(target, profile) {
  // Patch mode: merge longTermUpdates, add recentDynamics
  const updates = profile.longTermUpdates || profile;
  const preserve = profile.preserveExisting || [];
  const remove = profile.removeOrDowngrade || [];
  const recentUpdates = profile.recentDynamicsUpdates || [];
  const before = profileSnapshot(target);
  let recentChanged = false;

  for (const field of PROFILE_FIELDS) {
    if (isEmptyProfileText(target[field])) target[field] = '';
  }

  // Apply long-term updates (only for non-preserved fields, or if new value is meaningful)
  const longFields = PROFILE_FIELDS;
  for (const field of longFields) {
    const newVal = updates[field];
    if (newVal && (!preserve.includes(field) || !meaningfulProfileText(target[field]))) {
      const normalized = normalizeProfileValue(newVal, target[field] || '');
      if (normalized && normalized !== target[field]) target[field] = normalized;
    }
  }

  // Handle downgrades — phrase-level, not field-level wipe
  for (const item of remove) {
    if (item.field && longFields.includes(item.field)) {
      const oldVal = target[item.field] || '';
      if (item.phrase && oldVal.includes(item.phrase)) {
        // Remove only the specific phrase, keep rest
        target[item.field] = oldVal.replace(new RegExp(item.phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '').replace(/[，,、；;]\s*[，,、；;]+/g, '；').replace(/^[，,、；;\s]+|[，,、；;\s]+$/g, '').trim();
        if (!target.recentDynamics) target.recentDynamics = [];
        target.recentDynamics.push({
          topic: item.topic || item.reason || '降级内容',
          summary: item.phrase.slice(0, 200),
          evidenceCount: 1, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
          groups: item.groups || [], confidence: 0.3,
        });
        recentChanged = true;
      } else if (!item.phrase) {
        // No phrase = log warning, don't wipe field, only add recent dynamics
        if (!target.recentDynamics) target.recentDynamics = [];
        target.recentDynamics.push({
          topic: item.topic || item.reason || '降级警告(未指定短语,已保留长期画像)',
          summary: (item.reason || '') + ' — 原内容已保留',
          evidenceCount: 1, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
          groups: item.groups || [], confidence: 0.2,
        });
        recentChanged = true;
      }
    }
  }

  // Add/update recent dynamics
  if (!target.recentDynamics) target.recentDynamics = [];
  for (const rd of recentUpdates) {
    if (!rd.topic || !rd.summary) continue;
    const existing = target.recentDynamics.find((d) => d.topic === rd.topic);
    // Extract groups: prefer LLM-provided rd.groups, else from sample context
    let rdGroups = (rd.groups && rd.groups.length > 0) ? rd.groups : [];
    if (rdGroups.length === 0) {
      const allSamples = (target.samples || []).slice(-30);
      rdGroups = [...new Set(allSamples.map((s) => s.context?.groupId).filter(Boolean))];
    }
    if (existing) {
      existing.summary = rd.summary.slice(0, 300);
      existing.evidenceCount = (existing.evidenceCount || 1) + 1;
      existing.lastSeenAt = new Date().toISOString();
      existing.confidence = Math.min(1, (existing.confidence || 0.3) + 0.1);
      if (rdGroups.length > 0) existing.groups = [...new Set([...(existing.groups || []), ...rdGroups])];
      recentChanged = true;
    } else {
      target.recentDynamics.push({
        topic: rd.topic, summary: rd.summary.slice(0, 300),
        evidenceCount: 1, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
        groups: rdGroups, confidence: rd.confidence || 0.3,
      });
      recentChanged = true;
    }
  }

  // Decay old recent dynamics (older than 7 days -> reduce confidence, older than 14 -> remove)
  const now = Date.now();
  target.recentDynamics = (target.recentDynamics || []).filter((rd) => {
    const age = now - new Date(rd.lastSeenAt || rd.firstSeenAt).getTime();
    if (age > 14 * 86400000) return false;
    if (age > 7 * 86400000) rd.confidence = Math.max(0.1, (rd.confidence || 0.3) * 0.5);
    return true;
  }).slice(-15);

  // Save confidence
  const conf = profile.confidence || {};
  if (!target.profileMeta) target.profileMeta = {};
  const fields = ['traits', 'speechStyle', 'behavior', 'preferences'];
  const evidenceCounts = countEvidenceByField(target.samples || []);
  for (const field of fields) {
    const prev = target.profileMeta[field] || { confidence: 0, evidenceCount: 0, updatedAt: '' };
    target.profileMeta[field] = {
      confidence: Number.isFinite(conf[field]) ? Math.round(conf[field] * 100) / 100 : prev.confidence,
      evidenceCount: evidenceCounts[field] || 0,
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    changed: before !== profileSnapshot(target) || recentChanged,
    hasLongTerm: hasProfileContent(target),
    hasRecent: recentChanged,
  };
}

export function commitMemoryProfileResult(userId, result, options = {}) {
  const stamp = nowIso();
  let outcome = { ok: false, changed: false, hasProfile: false, reason: '没有找到记忆对象' };
  let profileLogEntry = null;
  updateDb((draft) => {
    const target = (draft.memories || []).find((entry) => String(entry.userId) === String(userId));
    if (!target) return;

    target.lastProfileAttemptAt = stamp;
    const applyResult = applyProfileUpdate(target, result?.profile || {});
    const hasProfile = hasProfileContent(target);
    target.profileFailureCount = 0;
    target.profileRetryAfter = '';
    if (hasProfile) {
      target.pendingCount = result?.pendingCountBefore !== undefined ? Math.max(0, Number(target.pendingCount || 0) - result.pendingCountBefore) : 0;
      target.lastProfiledAt = stamp;
      target.lastProfileError = '';
      target.lastProfileStatus = applyResult.changed ? 'updated' : 'checked';
      outcome = { ok: true, changed: applyResult.changed, hasProfile: true, reason: applyResult.changed ? '画像已更新' : '画像已检查，暂无变化' };
      profileLogEntry = { runId: result?.runId || '', event: applyResult.changed ? 'profile.patch_applied' : 'profile.no_change', userId: String(userId), detail: outcome.reason, meta: { changed: applyResult.changed, hasRecent: applyResult.hasRecent } };
    } else {
      target.lastProfileStatus = applyResult.hasRecent ? 'recent-only' : 'empty';
      target.lastProfileError = applyResult.hasRecent
        ? '仅产生近期动态，长期画像仍为空；保留待更新计数'
        : '模型未产出可保存的长期画像；保留待更新计数';
      outcome = { ok: true, changed: applyResult.changed, hasProfile: false, reason: target.lastProfileError };
      profileLogEntry = { runId: result?.runId || '', event: 'profile.no_change', userId: String(userId), detail: target.lastProfileError, meta: { changed: applyResult.changed, hasRecent: applyResult.hasRecent } };
    }
    target.updatedAt = stamp;

    if (!draft.usage) draft.usage = { totalTokens: 0, promptTokens: 0, completionTokens: 0, requests: 0, errors: 0 };
    const usage = result?.usage || {};
    if (!usage?.accounted) draft.usage.requests += 1;
    applyUsageTotals(draft.usage, usage);
    if (!draft.usageEvents) draft.usageEvents = [];
    draft.usageEvents.push({
      id: crypto.randomUUID(),
      groupId: options.groupId || '',
      userId: String(userId),
      model: options.model || activeModelName(draft.settings),
      provider: options.provider || draft.settings.llmProvider,
      kind: options.kind || 'memory',
      ...usageEventFields(usage),
      createdAt: stamp,
    });
    draft.usageEvents = draft.usageEvents.slice(-5000);
  });
  if (profileLogEntry) writeProfileLog(profileLogEntry);
  return outcome;
}

function countEvidenceByField(samples) {
  const counts = {};
  for (const s of samples) {
    if (!s.usedForProfile || s.riskLevel !== 'normal') continue;
    const text = String(s.content || '');
    if (/喜欢|讨厌|习惯|经常|一般|希望|想要|偏好|雷点/i.test(text)) counts.preferences = (counts.preferences || 0) + 1;
    if (/说话|语气|讲|说|称呼|叫|语气|口吻/i.test(text)) counts.speechStyle = (counts.speechStyle || 0) + 1;
    if (/性格|脾气|耐心|暴躁|温和|冷静|冲动|自信|自卑|内向|外向/i.test(text)) counts.traits = (counts.traits || 0) + 1;
    if (/互动|回复|回应|聊天|参与|接话|插话|沉默|潜水|活跃/i.test(text)) counts.behavior = (counts.behavior || 0) + 1;
  }
  return counts;
}

function enqueueProfileTask(userId, task) {
  profileQueueDepth += 1;
  const queuedAt = Date.now();
  const run = profileQueueTail.then(async () => {
    profileQueueDepth = Math.max(0, profileQueueDepth - 1);
    activeProfileUserId = userId;
    try {
      return await task(Date.now() - queuedAt);
    } finally {
      activeProfileUserId = '';
    }
  });
  profileQueueTail = run.catch(() => undefined);
  return run;
}

export function getMemoryProfileQueueStatus() {
  return {
    activeUserId: activeProfileUserId,
    queued: profileQueueDepth,
    trackedUsers: profileUpdatePromises.size,
  };
}

export function maybeUpdateMemoryProfile(event, options = {}) {
  const initialDb = readDb();
  if (!llmWorkAllowed(initialDb)) return Promise.resolve({ ok: false, skipped: true, reason: LLM_DISABLED_MESSAGE });
  const userId = String(event.userId || '');
  if (!userId) return Promise.resolve({ ok: false, skipped: true, reason: '画像用户为空' });
  const existing = profileUpdatePromises.get(userId);
  if (existing) return existing;

  const signal = llmRequestSignal(initialDb);
  const initialMemory = (initialDb.memories || []).find((entry) => String(entry.userId) === userId);
  if (!initialMemory || initialMemory.enabled === false) {
    return Promise.resolve({ ok: false, skipped: true, reason: '画像不存在或已停用' });
  }
  if (!options.force && tokenSaving(initialDb) && !memoryIsDueForProfile(initialDb, initialMemory)) return Promise.resolve({ ok: false, skipped: true, reason: '节能画像尚未达到阈值或更新间隔' });
  const initialRetryMs = profileRetryRemainingMs(initialMemory);
  if (!options.force && initialRetryMs > 0) {
    writeProfileLog({
      runId: '', event: 'profile.backoff', userId, nickname: initialMemory.nickname,
      groupId: event.groupId, detail: `画像失败退避中，约 ${Math.ceil(initialRetryMs / 60_000)} 分钟后重试`,
      meta: { retryAfter: initialMemory.profileRetryAfter, remainingMs: initialRetryMs }
    });
    return Promise.resolve({ ok: false, skipped: true, reason: '画像失败退避中', retryAfter: initialMemory.profileRetryAfter });
  }

  const runId = newRunId();
  writeProfileLog({
    runId, event: 'profile.queued', userId, nickname: initialMemory.nickname,
    groupId: event.groupId, detail: `画像更新已入队，前方 ${profileQueueDepth + (activeProfileUserId ? 1 : 0)} 个任务`,
    meta: { queueDepth: profileQueueDepth, activeUserId: activeProfileUserId, kind: options.kind || 'memory' }
  });

  let scheduled;
  scheduled = enqueueProfileTask(userId, async (queuedMs) => {
    const db = readDb();
    if (signal.aborted) return { ok: false, skipped: true, reason: LLM_DISABLED_MESSAGE, runId, queuedMs };
    const storedMemory = (db.memories || []).find((entry) => String(entry.userId) === userId);
    if (!storedMemory || storedMemory.enabled === false) {
      return { ok: false, skipped: true, reason: '画像不存在或已停用', runId, queuedMs };
    }
    if (!options.force && tokenSaving(db) && !memoryIsDueForProfile(db, storedMemory)) return { ok: false, skipped: true, reason: '节能画像尚未到更新时机' };
    const retryMs = profileRetryRemainingMs(storedMemory);
    if (!options.force && retryMs > 0) {
      writeProfileLog({
        runId, event: 'profile.backoff', userId, nickname: storedMemory.nickname,
        groupId: event.groupId, detail: `轮到执行时仍处于失败退避，约 ${Math.ceil(retryMs / 60_000)} 分钟后重试`,
        meta: { retryAfter: storedMemory.profileRetryAfter, remainingMs: retryMs, queuedMs }
      });
      return { ok: false, skipped: true, reason: '画像失败退避中', retryAfter: storedMemory.profileRetryAfter, runId, queuedMs };
    }
    const circuitReason = profileLlmCircuitReason(db);
    // 熔断默认连手动入口一起挡，但单人「重新计算画像」允许绕过一次：那是用户在
    // 主动排障，被自己的体检拦住只会让人以为功能坏了。批量重算不享受这个豁免 ——
    // 上游真挂的时候，一百个用户挨个绕过去就是一百个 240 秒。
    if (circuitReason && options.bypassCircuit === true) {
      writeProfileLog({
        runId, event: 'profile.circuit_bypassed', userId, nickname: storedMemory.nickname,
        groupId: event.groupId, detail: `手动重算绕过画像熔断：${circuitReason}`,
        meta: { circuitReason, queuedMs, failures: profileLlmCircuit.failures }
      });
    } else if (circuitReason) {
      writeProfileLog({
        runId, event: 'profile.circuit_skipped', userId, nickname: storedMemory.nickname,
        groupId: event.groupId, detail: `画像模型熔断中，本次跳过：${circuitReason}`,
        meta: {
          circuitReason, queuedMs, kind: options.kind || 'memory',
          failures: profileLlmCircuit.failures, until: profileLlmCircuit.until
        }
      });
      return { ok: false, skipped: true, reason: `画像模型熔断中：${circuitReason}`, runId, queuedMs };
    }
    const memory = options.profilingRule === undefined
      ? storedMemory
      : { ...storedMemory, profilingRule: String(options.profilingRule || '') };
    const pendingCountBefore = Number(memory.pendingCount || 0);
    const lastAttemptAt = storedMemory.lastProfileAttemptAt;
    const attemptAt = nowIso();
    if (tokenSaving(db)) updateDb(draft => {
      const current = (draft.memories || []).find(entry => String(entry.userId) === userId);
      if (current) current.lastProfileAttemptAt = attemptAt;
    });
    try {
      const result = await updateMemoryProfile(db, memory, { runId, signal });
      if (!result) return { ok: false, skipped: true, reason: '画像模型未返回结果', runId, queuedMs };
      if (tokenSaving(db)) result.pendingCountBefore = pendingCountBefore;
      // 成功一次就清零连续失败计数，下次再坏仍从 10 分钟起步。
      profileLlmCircuit = clearProfileCircuit();
      const outcome = commitMemoryProfileResult(userId, result, {
        groupId: event.groupId,
        model: result.model || activeModelName(db.settings),
        provider: result.provider || db.settings.llmProvider,
        kind: options.kind || 'memory'
      });
      return { ...outcome, runId, usage: result.usage || {}, queuedMs };
    } catch (error) {
      if (error instanceof LlmDisabledError) {
        if (tokenSaving(db)) updateDb(draft => {
          const current = (draft.memories || []).find(entry => String(entry.userId) === userId);
          if (current?.lastProfileAttemptAt === attemptAt) current.lastProfileAttemptAt = lastAttemptAt;
        });
        return { ok: false, skipped: true, reason: LLM_DISABLED_MESSAGE, runId, queuedMs };
      }
      if (isProfileCircuitWorthyError(error)) tripProfileLlmCircuit(db, error);
      let retryAfter = '';
      let failureCount = 1;
      updateDb((draft) => {
        const target = (draft.memories || []).find((entry) => String(entry.userId) === userId);
        if (target) {
          failureCount = Number(target.profileFailureCount || 0) + 1;
          retryAfter = new Date(Date.now() + profileRetryDelayMs(failureCount)).toISOString();
          target.lastProfileAttemptAt = nowIso();
          target.lastProfileStatus = 'error';
          target.lastProfileError = error.message || String(error);
          target.profileFailureCount = failureCount;
          target.profileRetryAfter = retryAfter;
          target.updatedAt = nowIso();
        }
        if (!draft.decisions) draft.decisions = [];
        draft.decisions.push({
          id: crypto.randomUUID(), messageId: event.messageId, groupId: event.groupId,
          userId, shouldReply: false,
          reason: `长期记忆更新失败：${error.message}`, createdAt: nowIso()
        });
      });
      writeProfileLog({
        runId: error.profileRunId || runId,
        event: 'profile.error',
        userId,
        nickname: memory.nickname,
        groupId: event.groupId,
        detail: error.message || String(error),
        meta: {
          provider: db.settings.llmProvider,
          apiBaseUrl: db.settings.apiBaseUrl,
          model: activeModelName(db.settings),
          queuedMs,
          failureCount,
          retryAfter,
          circuitUntil: isProfileCircuitWorthyError(error) ? new Date(profileLlmCircuit.until).toISOString() : ''
        }
      });
      return { ok: false, error: error.message || String(error), reason: error.message || String(error), runId, queuedMs, retryAfter };
    }
  });
  profileUpdatePromises.set(userId, scheduled);
  const cleanup = () => {
    if (profileUpdatePromises.get(userId) === scheduled) profileUpdatePromises.delete(userId);
  };
  scheduled.then(cleanup, cleanup);
  return scheduled;
}

export function maybeSweepDueMemoryProfiles(event) {
  const db = readDb();
  if (!llmWorkAllowed(db)) return { started: false, reason: LLM_DISABLED_MESSAGE };
  if (tokenSaving(db)) return { started: false, reason: '节能模式只在新增交流时更新画像' };
  const now = Date.now();
  if (now - lastMemorySweepAt < MEMORY_SWEEP_INTERVAL_MS) return { started: false, reason: '画像补偿队列冷却中' };
  if (db.settings.memoryEnabled === false) return { started: false, reason: '长期记忆已关闭' };
  if (db.settings.memoryAutoSweepEnabled === false) return { started: false, reason: '画像后台补偿已关闭' };
  const target = findDueMemoryProfileTarget(db);
  if (!target) return { started: false, reason: '没有达到补偿更新阈值的画像' };

  const memory = target.memory;
  const userId = String(memory.userId);
  if (profileUpdatePromises.has(userId)) return { started: false, reason: '目标画像已在队列中' };
  lastMemorySweepAt = now;
  const groupId = event.groupId || (memory.groupsSeen || []).slice(-1)[0] || '';
  const sweepEvent = {
    ...event,
    userId,
    nickname: memory.nickname || userId,
    groupId,
    messageId: `${event.messageId || 'memory-sweep'}:${userId}`,
  };
  updateDb((draft) => {
    if (!draft.decisions) draft.decisions = [];
    draft.decisions.push({
      id: crypto.randomUUID(),
      messageId: sweepEvent.messageId,
      groupId,
      userId,
      shouldReply: false,
      reason: `长期记忆后台补偿更新：pending ${memory.pendingCount || 0}/${target.thresholds.updateEvery}`,
      createdAt: nowIso()
    });
  });
  void runBackgroundTask('memory.profile-sweep', () => maybeUpdateMemoryProfile(sweepEvent));
  return { started: true, reason: '已启动画像后台补偿更新', userId };
}
