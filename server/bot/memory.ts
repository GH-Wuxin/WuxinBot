// Long-term memory is reviewed outside the reply path. Chat admission only
// records a pointer to the message already being saved.
import { tokenSaving, savingMemoryThresholds, savingMemoryDue } from './tokenSaving.js';
import { registerPublicFeature } from './features.js';
import { llmWorkAllowed, llmRequestSignal, LlmDisabledError, LLM_DISABLED_MESSAGE } from '../llmPolicy.js';
import { readDb, updateDb, nowIso } from '../store.js';
import { messageAccount } from '../messageFacts.js';
import { llmProvider } from './llm.js';
import { trustInteractionBonus } from './trust.js';
import { writeProfileLog, newRunId } from './profileLog.js';
import { activeModelName } from '../modelConfig.js';
import { runBackgroundTask } from '../backgroundTasks.js';
import { clearProfileCircuit, profileCircuitBlockReason, tripProfileCircuit } from './profileCircuit.js';
import { activeProfiles, conversationMemory, memoryEvent, memoryOwner, permitsMemory } from './memoryScope.js';
import { fields, candidateText } from './profileV3.js';
import { MemoryRevoked, processMemory } from './memoryWorker.js';

registerPublicFeature({id:'conversation_memory',description:'按既有设置整理对话记忆和画像，在后台更新；这不是查询他群或他人私聊记录的入口。',trigger:'automatic',visibility:'public',
  state:(db)=>db.settings?.memoryEnabled===true&&llmWorkAllowed(db)?'automatic':'disabled'});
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
let profileLlmCircuit = clearProfileCircuit();
let profileQueueDepth = 0;
let activeProfileUserId = '';
let lastMemorySweepAt = 0;
const imageJobs = new Map();
export function isEmptyProfileText(value: unknown) {
  return typeof value !== 'string' || !value.trim();
}
export function hasProfileContent(memory: any) {
  return Boolean(memory && fields.some(key => !isEmptyProfileText(memory[key])));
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
  const thresholds = thresholdsForMemory(db, memory);
  const profileMessages = Number(memory.profileMessageCount || 0);
  const pending = Number(memory.pendingCount || 0);
  if (profileMessages < thresholds.minMessages) return false;
  if (tokenSaving(db)) return savingMemoryDue(db, memory, thresholds, hasProfileContent(memory));
  if (pending >= thresholds.updateEvery) return true;
  return pending > 0 && !hasProfileContent(memory)
    && (memory.lastProfileStatus === 'error' || !hasRecentProfileAttempt(memory, 30));
}

export function findDueMemoryProfileTarget(db) {
  const candidates = activeProfiles(db)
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

export function ensureConversationMemory(draft, event, importance = {level:2, label:'手动创建'}) {
  if (!permitsMemory(draft, event)) return null;
  const accountId = messageAccount(draft, event);
  let owner = memoryOwner(draft, event.userId);
  if (!owner) {
    draft.memories.push({
      id:crypto.randomUUID(), userId:event.userId, enabled:true, importanceLevel:importance.level,
      messageCount:0, groupsSeen:[], profiles:[], createdAt:nowIso(),
    });
    owner = memoryOwner(draft, event.userId);
  }
  owner.profiles ||= [];
  let profile = conversationMemory(draft, event);
  if (!profile) {
    owner.profiles.push({
      id:crypto.randomUUID(), accountId, groupId:String(event.groupId), userId:String(event.userId),
      revision:0, messageCount:0, profileMessageCount:0, pendingCount:0, pendingIds:[],
      samples:[], profileMeta:{}, recentDynamics:[], createdAt:nowIso(),
    });
    profile = conversationMemory(draft, event);
  }
  return profile;
}

// Append only the source reference in the existing inbound transaction.
export function recordMemoryObservation(draft, event, userPolicy, row) {
  if (!llmWorkAllowed(draft) || !row?.inContext || row.role !== 'user' || row.type !== 'group'
      || row.accountId !== messageAccount(draft, event) || row.groupId !== event.groupId || row.userId !== event.userId) return null;
  const importance = memoryImportance(draft, userPolicy);
  if (!importance.remember) return null;
  const profile = ensureConversationMemory(draft, event, importance);
  if (!profile || profile.pendingIds.includes(row.id) || profile.samples.some(sample => sample.id === row.id)) return null;
  const owner = memoryOwner(draft, event.userId);
  owner.nickname = event.nickname || owner.nickname || event.userId;
  owner.importanceLevel = Math.max(Number(owner.importanceLevel || 0), importance.level);
  owner.importanceLabel = importance.label;
  profile.importanceLevel = owner.importanceLevel;
  owner.messageCount = Number(owner.messageCount || 0) + 1;
  profile.messageCount++;
  profile.profileMessageCount++;
  profile.pendingCount++;
  profile.pendingIds.push(row.id);
  // Raw text already follows chat retention. Missing IDs are discarded
  // by the worker and can never be reconstructed from an old profile.
  profile.updatedAt = owner.updatedAt = nowIso();
  return { ...memoryEvent(profile), rowId:row.id, hasImages:Boolean(row.media?.images?.length) };
}

function imageAllowed(db, row, profile) {
  if (tokenSaving(db) || !canUseVisionForMemory(db) || !row?.media?.images?.length) return false;
  const direct = (row.atTargets || []).some(id => String(id) === profile.accountId);
  if (direct || candidateText(row.content)) return true;
  const policy = String(db.settings.visionMemoryPureImagePolicy || 'important');
  if (policy === 'off' || policy !== 'all' && profile.importanceLevel < 3) return false;
  return autoImageMemoryBudget(db, profile, policy).ok;
}

function failureMessage(error) {
  if (isProfileTimeoutError(error)) return '画像模型请求超时';
  if (isProfileAuthError(error)) return '画像模型认证失败';
  if (isProfileModelUnavailableError(error)) return '画像模型暂不可用';
  return '画像请求失败或结果未通过校验，已保留待处理记录';
}

type Options = { profilingRule?:string; force?:boolean; bypassCircuit?:boolean; kind?:string; imageId?:string; automatic?:boolean };
const skipped = (reason:string) => ({ok:false, skipped:true, reason});

export function maybeUpdateMemoryProfile(event, options:Options = {}): Promise<any> {
  const db = readDb();
  if (!llmWorkAllowed(db)) return Promise.resolve(skipped(LLM_DISABLED_MESSAGE));
  const current = conversationMemory(db, event);
  if (!current) return Promise.resolve(skipped('本会话没有可用的画像或已关闭记忆'));
  const target = memoryEvent(current);
  const { userId, groupId } = target;
  const imageId = options.imageId;
  const jobs = imageId ? imageJobs : profileUpdatePromises;
  const key = JSON.stringify([target.profileId, current.revision, imageId || '']);
  const existing = jobs.get(key);
  if (existing) return existing;
  const revision = current.revision;
  const signal = llmRequestSignal(db);
  const runId = newRunId();
  const log = (event:Parameters<typeof writeProfileLog>[0]['event'], detail:string, meta = {}) => writeProfileLog({ runId, event, userId, groupId, detail, meta });
  const allowed = (live, profile) => {
    if (!profile || profile.revision !== revision || signal.aborted || !llmWorkAllowed(live)) return '记忆任务已取消';
    if (imageId) {
      const row = live.messages.find(m => m.id === imageId);
      if (!profile.pendingIds.includes(imageId) || !imageAllowed(live, row, profile)) return '当前图片不参与记忆';
    } else if (!options.force && (options.automatic || tokenSaving(live)) && !memoryIsDueForProfile(live, profile)) {
      return '画像尚未到更新时机';
    }
    if (!options.force && profileRetryRemainingMs(profile) > 0) return '画像失败退避中';
    return '';
  };
  const blocked = allowed(db, current);
  if (blocked) return Promise.resolve(skipped(blocked));
  log('profile.queued', '后台记忆任务已入队', {queueDepth:profileQueueDepth, kind:options.kind || 'memory'});
  const scheduled = enqueueProfileTask(userId, async (queuedMs) => {
    const live = readDb();
    const profile = conversationMemory(live, target);
    const reason = allowed(live, profile);
    if (reason) return skipped(reason);
    const circuitReason = profileLlmCircuitReason(live);
    if (circuitReason && options.bypassCircuit === true) {
      log('profile.circuit_bypassed', '手动重算绕过画像熔断');
    } else if (circuitReason) {
      log('profile.circuit_skipped', '画像通道暂不可用', {failures:profileLlmCircuit.failures});
      return { ...skipped('画像熔断中，' + circuitReason), circuitOpen:true, runId, queuedMs };
    }
    log('profile.run_started', '后台记忆任务开始', {queuedMs});
    try {
      const result = await processMemory({
        event:target, signal, timeoutMs:profileUpdateTimeoutMs(live.settings), runId, imageId,
        profilingRule:options.profilingRule,
        imageAllowed:(current, row) => imageAllowed(current, row, conversationMemory(current, target)),
      });
      profileLlmCircuit = clearProfileCircuit();
      log(result.changed ? 'profile.patch_applied' : 'profile.no_change', result.reason, {accepted:result.accepted});
      return { ...result, runId, queuedMs };
    } catch (error) {
      if (signal.aborted || error instanceof LlmDisabledError || error instanceof MemoryRevoked) {
        return skipped('记忆任务已取消，结果未写入');
      }
      const message = failureMessage(error);
      if (isProfileCircuitWorthyError(error)) tripProfileLlmCircuit(live, new Error(message));
      updateDb(draft => {
        const targetProfile = conversationMemory(draft, target);
        if (!targetProfile || targetProfile.revision !== revision) return;
        const failures = Number(targetProfile.profileFailureCount || 0) + 1;
        Object.assign(targetProfile, {
          profileFailureCount:failures, lastProfileAttemptAt:nowIso(), lastProfileStatus:'error',
          lastProfileError:message, profileRetryAfter:new Date(Date.now() + profileRetryDelayMs(failures)).toISOString(),
        });
      });
      log('profile.error', message);
      return {ok:false, reason:message, error:message, runId, queuedMs};
    }
  });
  jobs.set(key, scheduled);
  const cleanup = () => { if (jobs.get(key) === scheduled) jobs.delete(key); };
  scheduled.then(result => {
    cleanup();
    if (imageId || !result.ok) return;
    // Messages received during inference shared the first promise. Drain
    // another complete batch even if nobody sends a subsequent message.
    const live = readDb();
    if (memoryIsDueForProfile(live, conversationMemory(live, target))) {
      void runBackgroundTask('memory.follow-up', () => maybeUpdateMemoryProfile(target, {automatic:true}));
    }
  }, cleanup).catch(cleanup);
  return scheduled;
}

export function maybeRecordImageMemorySummary(event, _policy?:unknown) {
  if (!event.rowId) return Promise.resolve(skipped('没有可核验的图片来源'));
  return maybeUpdateMemoryProfile(event, { imageId:event.rowId, kind:'image-memory-summary' });
}

export function maybeSweepDueMemoryProfiles(_event?) {
  const db = readDb();
  if (!llmWorkAllowed(db) || tokenSaving(db) || db.settings.memoryAutoSweepEnabled === false
      || Date.now() - lastMemorySweepAt < MEMORY_SWEEP_INTERVAL_MS) return {started:false};
  lastMemorySweepAt = Date.now();
  const target = findDueMemoryProfileTarget(db);
  if (!target) return {started:false};
  void runBackgroundTask('memory.profile-sweep', () => maybeUpdateMemoryProfile(memoryEvent(target.memory), {automatic:true}));
  return {started:true, userId:target.memory.userId};
}

export function scheduleMemoryWork(ticket) {
  if (!ticket) return;
  void runBackgroundTask('memory.observe', async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (ticket.hasImages) await maybeRecordImageMemorySummary(ticket);
    const db = readDb();
    const profile = conversationMemory(db, ticket);
    if (memoryIsDueForProfile(db, profile)) await maybeUpdateMemoryProfile(ticket, {automatic:true});
    else maybeSweepDueMemoryProfiles();
  });
}
