/**
 * Pippi presence / inner-life layer.
 *
 * Every enabled group message is observed, even when Pippi does not reply.
 * Per-message effects are deliberately tiny; a periodic reflection pass folds
 * them into durable impressions, mood and open threads. This module never
 * sends a message and never decides whether Pippi should speak.
 */
import crypto from 'node:crypto';
import { getDataDir, readDb, updateDb } from '../store.js';
import { runBackgroundTask } from '../backgroundTasks.js';
import { llmWorkAllowed, LlmDisabledError } from '../llmPolicy.js';
import { blockedMember, observationKey, onObservationPolicyChange, roomAllowsObservation } from './observationPolicy.js';
import { commitSelfProposal, PUBLIC_MOOD_TONES, readPippiSelf, selfScopeVisible } from './social/self.js';
import { readSocialPerson } from './social/state.js';
import { registerPublicFeature } from './features.js';

registerPublicFeature({id:'presence',description:'在已开启的群聊中理解上下文、氛围和正在讨论的事情，相关整理在后台进行；不会公开其他会话的记录。',trigger:'automatic',visibility:'public',
  state:(db,event)=>llmWorkAllowed(db)&&shouldObserve(db,event)?'automatic':'disabled'});
import { completeChat } from './llm.js';
import type { BotEvent } from '../types.js';
import type {
  PresenceGroup,
  PresenceSelf,
  PresenceState,
} from './social/types.js';

const MAX_PENDING = 80;
const MAX_OBSERVATIONS = 120;
const MAX_NOTICING = 12;
const MAX_THREADS = 8;
const MAX_CULTURE = 12;
const MAX_PEOPLE = 300;
const BATCH_SIZE = 8;
const BATCH_MIN = 6;
const BATCH_DELAY_MS = 45_000;
const REFLECTION_DELAY_MS = 20 * 60_000;
const REFLECTION_MIN_OBSERVATIONS = 8;
const PERSIST_INTERVAL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 5 * 60_000;
const MAX_SEEN_IDS = 800;

interface PendingMessage {
  messageId: string;
  userId: string;
  nickname: string;
  text: string;
  at: string;
  atTargets: string[];
  replyTo: string;
  imageCount: number;
  direct: boolean;
}

interface GroupRuntime {
  key: string;
  controller: AbortController;
  groupId: string;
  pending: PendingMessage[];
  seenIds: Set<string>;
  timer?: NodeJS.Timeout;
  batchInflight: boolean;
  reflectInflight: boolean;
  lastBatchAt: number;
  lastReflectionAt: number;
  lastPersistAt: number;
  failureUntil: number;
  failureReason: string;
  batchWindowStart: number;
  batchCount: number;
  reflectionWindowStart: number;
  reflectionCount: number;
}

let cachedState: PresenceState | null = null;
let cachedDataDir = '';
const runtimes = new Map<string, GroupRuntime>();

function nowIso() {
  return new Date().toISOString();
}

function clamp(value: number, min = 0, max = 100) {
  return Math.max(min, Math.min(max, Number(value) || 0));
}

function text(value: unknown, max = 200) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function emptySelf(): PresenceSelf {
  const at = nowIso();
  return {
    mood: { label: '平静', reason: '', updatedAt: at },
    valence: 50,
    energy: 60,
    interest: 50,
    focus: [],
    updatedAt: at,
  };
}

function emptyState(account: string): PresenceState {
  return { version: 2, account, groups: {}, updatedAt: '' };
}

function emptyGroup(groupId: string): PresenceGroup {
  return {
    groupId: String(groupId),
    inner: emptySelf(),
    people: {},
    threads: [],
    culture: [],
    observations: [],
    noticing: [],
    updatedAt: nowIso(),
  };
}

function stateFor(db: any): PresenceState {
  const dir = getDataDir(), account = String(db.settings.selfQq || '');
  if (!cachedState || cachedDataDir !== dir || cachedState.account !== account) {
    const stored = db.socialV2?.presence;
    cachedState = stored?.version === 2 && stored.account === account
      ? structuredClone(stored) : emptyState(account);
    cachedDataDir = dir;
  }
  return cachedState!;
}

// Social self owns mood. Only a finite public tone may cross a conversation boundary.
export function visibleMood(db: any, scope: string) {
  const mood = readPippiSelf(db).mood;
  if (!mood) return { label: '平静', reason: '', updatedAt: '' };
  if (selfScopeVisible(mood.scope, scope)) return { label: mood.label, reason: mood.reason, updatedAt: mood.updatedAt };
  return { label: PUBLIC_MOOD_TONES.includes(mood.publicTone as any) ? mood.publicTone : '平静', reason: '', updatedAt: mood.updatedAt };
}

onObservationPolicyChange(db => {
  for (const [id, runtime] of runtimes) {
    if (runtime.key === observationKey(db, id) && cachedDataDir === getDataDir()) continue;
    runtime.controller.abort();
    if (runtime.timer) clearTimeout(runtime.timer);
    runtimes.delete(id);
    if (cachedState) {
      const stored = db.socialV2?.presence;
      if (stored?.account === cachedState.account && stored.groups[id]) cachedState.groups[id] = structuredClone(stored.groups[id]);
      else delete cachedState.groups[id];
    }
  }
  // A previously loaded room may have no pending tasks.
  if (cachedState) for (const [id, room] of Object.entries(cachedState.groups)) {
    if (Object.keys(room.people).some(user => blockedMember(db, id, user))) delete cachedState.groups[id];
  }
});

function current(runtime: GroupRuntime): boolean {
  const db = readDb();
  return runtimes.get(runtime.groupId) === runtime && !runtime.controller.signal.aborted
    && !!runtime.key && runtime.key === observationKey(db, runtime.groupId) && llmWorkAllowed(db);
}


function groupFor(state: PresenceState, groupId: string): PresenceGroup {
  const id = String(groupId);
  const group = state.groups[id];
  if (group && typeof group === 'object') {
    if (!group.people || typeof group.people !== 'object' || Array.isArray(group.people)) group.people = {};
    if (!Array.isArray(group.threads)) group.threads = [];
    if (!Array.isArray(group.culture)) group.culture = [];
    if (!Array.isArray(group.observations)) group.observations = [];
    if (!Array.isArray(group.noticing)) group.noticing = [];
    return group;
  }
  const created = emptyGroup(id);
  state.groups[id] = created;
  return created;
}

function runtimeFor(groupId: string): GroupRuntime {
  const id = String(groupId);
  let runtime = runtimes.get(id);
  if (!runtime) {
    runtime = {
      groupId: id,
      key: observationKey(readDb(), id),
      controller: new AbortController(),
      pending: [],
      seenIds: new Set(),
      batchInflight: false,
      reflectInflight: false,
      lastBatchAt: 0,
      lastReflectionAt: 0,
      lastPersistAt: 0,
      failureUntil: 0,
      failureReason: '',
      batchWindowStart: 0,
      batchCount: 0,
      reflectionWindowStart: 0,
      reflectionCount: 0,
    };
    runtimes.set(id, runtime);
  }
  return runtime;
}

function rememberSeen(runtime: GroupRuntime, messageId: string) {
  if (!messageId) return false;
  if (runtime.seenIds.has(messageId)) return false;
  runtime.seenIds.add(messageId);
  if (runtime.seenIds.size > MAX_SEEN_IDS) {
    const oldest = runtime.seenIds.values().next().value;
    if (oldest) runtime.seenIds.delete(oldest);
  }
  return true;
}

function presenceModel(db: any): string {
  const model = String(db?.settings?.model || '').trim();
  // Presence deliberately stays on Flash. If the operator has selected Eco
  // for another path, strip the suffix for this background layer.
  return /-eco$/i.test(model) ? model.replace(/-eco$/i, '') : model;
}

function recentSelfMessages(db: any, groupId: string) {
  return (db.messages || [])
    .filter((message: any) => message.role === 'assistant' && message.type === 'group'
      && String(message.accountId || '') === String(db.settings.selfQq || '')
      && !blockedMember(db, groupId, message.replyToUserId)
      && String(message.groupId) === String(groupId) && message.inContext !== false)
    .slice(-4)
    .map((message: any) => ({
      text: String(message.content || '').slice(0, 240),
      at: message.createdAt,
    }));
}

function shouldObserve(db: any, event: BotEvent): boolean {
  const groupId = String(event.groupId);
  if (!roomAllowsObservation(db, groupId) || !llmWorkAllowed(db)) return false;
  if (event.type !== 'group' || event.source === 'pippi-activity') return false;
  const sender = String(event.userId || '');
  const account = String((event as any).accountId || (event as any).raw?.self_id || db.settings.selfQq);
  if (!event.messageId || !sender || account !== String(db.settings.selfQq) || sender === account) return false;
  if (blockedMember(db, groupId, sender) || blockedMember(db, groupId, (event as any).quotedMessage?.userId)) return false;
  return !String(event.text || '').trim().startsWith('/');
}

function scheduleBatch(runtime: GroupRuntime) {
  if (runtime.batchInflight || runtime.timer) return;
  const delay = runtime.pending.length >= BATCH_MIN ? 800 : BATCH_DELAY_MS;
  runtime.timer = setTimeout(() => {
    runtime.timer = undefined;
    void runBackgroundTask('presence.batch', () => flushPresence(runtime.groupId));
  }, delay);
  runtime.timer.unref?.();
}

function scheduleReflection(runtime: GroupRuntime) {
  if (runtime.reflectInflight) return;
  void runBackgroundTask('presence.reflect', () => reflectPresence(runtime.groupId));
}

/** Queue one message for observation. Never throws into the inbound path. */
export function observeMessage(event: BotEvent, options: { schedule?: boolean } = {}): void {
  try {
    const db = readDb();
    if (!shouldObserve(db, event)) return;
    const state = stateFor(db);
    const groupState = groupFor(state, event.groupId);
    const runtime = runtimeFor(event.groupId);
    if (!rememberSeen(runtime, event.messageId)) return;

    const at = nowIso();
    const direct = Boolean((event as any).socialDirect || (event as any).socialNamed);

    let person = groupState.people[String(event.userId)];
    if (!person) {
      person = {
        userId: String(event.userId),
        impression: '',
        warmth: 50,
        familiarity: 0,
        lastSeenAt: at,
        evidenceIds: [],
      };
      groupState.people[String(event.userId)] = person;
    }
    person.lastSeenAt = at;
    person.evidenceIds = [...person.evidenceIds, event.messageId].slice(-40);
    const peopleCount = Object.keys(groupState.people).length;
    if (peopleCount > MAX_PEOPLE) {
      const oldest = Object.values(groupState.people)
        .sort((a, b) => String(a.lastSeenAt).localeCompare(String(b.lastSeenAt)))[0];
      if (oldest) delete groupState.people[oldest.userId];
    }

    runtime.pending.push({
      messageId: event.messageId,
      userId: String(event.userId),
      nickname: String(event.nickname || event.userId),
      text: String(event.text || '').slice(0, 600),
      at,
      atTargets: event.atTargets || [],
      replyTo: event.replyMessageId || '',
      imageCount: event.images?.length || 0,
      direct,
    });
    if (runtime.pending.length > MAX_PENDING) runtime.pending.splice(0, runtime.pending.length - MAX_PENDING);
    groupState.updatedAt = at;
    state.updatedAt = at;
    if (options.schedule !== false && llmWorkAllowed(db)) scheduleBatch(runtime);
  } catch (error) {
    // Observation must never break normal message handling.
    console.error('[presence] observe failed:', String((error as any)?.message || error).slice(0, 300));
  }
}

function parseObject(raw: unknown): any {
  const value = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('presence output is not JSON');
  return JSON.parse(value.slice(start, end + 1));
}

function addThread(group: PresenceGroup, input: any, evidenceIds: string[]) {
  const topic = text(input?.topic, 120);
  if (!topic) return;
  const participants = Array.isArray(input?.participants)
    ? input.participants.map((id: unknown) => String(id)).filter(Boolean).slice(0, 8)
    : [];
  const existing = group.threads.find((thread) => thread.topic.toLowerCase() === topic.toLowerCase()
    || thread.id === String(input?.id || ''));
  const at = nowIso();
  if (existing) {
    existing.note = text(input?.note, 240) || existing.note;
    existing.status = input?.status === 'closed' ? 'closed' : 'open';
    existing.participants = [...new Set([...existing.participants, ...participants])].slice(0, 8);
    existing.evidenceIds = [...new Set([...existing.evidenceIds, ...evidenceIds])].slice(-40);
    existing.updatedAt = at;
    return;
  }
  group.threads.push({
    id: crypto.randomUUID(),
    topic,
    participants,
    status: input?.status === 'closed' ? 'closed' : 'open',
    note: text(input?.note, 240),
    evidenceIds: [...new Set(evidenceIds)].slice(-40),
    createdAt: at,
    updatedAt: at,
  });
  group.threads = group.threads
    .sort((a, b) => Number(a.status === 'open' ? 0 : 1) - Number(b.status === 'open' ? 0 : 1)
      || String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, MAX_THREADS);
}

function addCulture(group: PresenceGroup, input: any, evidenceIds: string[]) {
  const phrase = text(input?.phrase, 60);
  if (!phrase) return;
  const existing = group.culture.find((item) => item.phrase.toLowerCase() === phrase.toLowerCase());
  const at = nowIso();
  if (existing) {
    existing.meaning = text(input?.meaning, 160) || existing.meaning;
    existing.strength = Math.min(10, existing.strength + 1);
    existing.evidenceIds = [...new Set([...existing.evidenceIds, ...evidenceIds])].slice(-40);
    existing.updatedAt = at;
    return;
  }
  group.culture.push({
    phrase,
    meaning: text(input?.meaning, 160),
    strength: 1,
    evidenceIds: [...new Set(evidenceIds)].slice(-40),
    updatedAt: at,
  });
  group.culture = group.culture
    .sort((a, b) => b.strength - a.strength || String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, MAX_CULTURE);
}

function applyObservations(state: PresenceState, group: PresenceGroup, observations: any[], batch: PendingMessage[]) {
  const allowedIds = new Set(batch.map((message) => message.messageId));
  const allowedUsers = new Set(batch.map((message) => message.userId));
  const at = nowIso();
  for (const raw of Array.isArray(observations) ? observations : []) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.messageIds) || raw.messageIds.some((id: unknown) => !allowedIds.has(String(id)))) continue;
    const messageIds = raw.messageIds.map(String);
    if (!messageIds.length) continue;
    const salience = clamp(Number(raw.salience) || 0, 0, 1);
    const noticed = text(raw.noticed, 240);
    const topic = text(raw.topic, 100);
    const sentiment = text(raw.sentiment, 80);

    const inner = group.inner;
    inner.valence = clamp(inner.valence + clamp(Number(raw.moodDelta) || 0, -1, 1) * 0.6);
    inner.energy = clamp(inner.energy + clamp(Number(raw.energyDelta) || 0, -1, 1) * 0.6);
    inner.interest = clamp(inner.interest + clamp(Number(raw.interestDelta) || 0, -1, 1) * 0.6);
    inner.updatedAt = at;

    for (const personDelta of Array.isArray(raw.people) ? raw.people : []) {
      if (!personDelta || !allowedUsers.has(String(personDelta.userId))) continue;
      const userId = String(personDelta.userId);
      const person = group.people[userId] || {
        userId,
        impression: '',
        warmth: 50,
        familiarity: 0,
        lastSeenAt: at,
        evidenceIds: [],
      };
      if (personDelta.impression) person.impression = text(personDelta.impression, 240);
      person.evidenceIds = [...new Set([...person.evidenceIds, ...messageIds])].slice(-40);
      person.lastSeenAt = at;
      group.people[userId] = person;
    }

    if (raw.openThread && typeof raw.openThread === 'object') addThread(group, raw.openThread, messageIds);
    if (raw.culture && typeof raw.culture === 'object') addCulture(group, raw.culture, messageIds);

    if (noticed) {
      group.observations.push({
        id: crypto.randomUUID(),
        messageIds,
        topic,
        sentiment,
        salience,
        noticed,
        createdAt: at,
      });
      if (salience >= 0.45) {
        group.noticing = [...new Set([noticed, ...group.noticing])].slice(0, MAX_NOTICING);
      }
    }
  }
  group.observations = group.observations.slice(-MAX_OBSERVATIONS);
  group.updatedAt = at;
  state.updatedAt = at;
}

async function observeWithModel(db: any, state: PresenceState, group: PresenceGroup, batch: PendingMessage[], invoke: typeof completeChat, runtime: GroupRuntime) {
  const selfMessages = recentSelfMessages(db, group.groupId);
  const payload = {
    now: nowIso(),
    bot: { name: 'Pippi', userId: String(db.settings.selfQq || '').trim() || null },
    self: {
      mood: visibleMood(db, 'group:' + group.groupId).label,
      energy: Math.round(group.inner.energy),
      interest: Math.round(group.inner.interest),
      focus: group.inner.focus.slice(-4),
    },
    selfMessages,
    group: {
      knownPeople: Object.values(group.people).slice(-12).map((person) => ({
        userId: person.userId,
        impression: person.impression,
      })),
      openThreads: group.threads.filter((thread) => thread.status === 'open').slice(-4)
        .map((thread) => ({ topic: thread.topic, note: thread.note })),
      culture: group.culture.slice(0, 6).map((item) => ({ phrase: item.phrase, meaning: item.meaning })),
    },
    messages: batch.map((message) => ({
      messageId: message.messageId,
      userId: message.userId,
      nickname: message.nickname,
      text: message.text.slice(0, 300),
      direct: message.direct,
      images: message.imageCount,
      at: message.at,
    })),
  };
  const response = await invoke(db, {
    model: presenceModel(db), signal: runtime.controller.signal,
    messages: [
      {
        role: 'system',
        content: [
          '你是 Pippi 的后台观察层，不是回复者。只输出 JSON，不要写群聊回复。',
          'Pippi 就是你自己，不是群里的第三个人。群友说「pippi」「叫你说话」「恢复 pippi 的 LLM」都是在说你；@ 的 QQ 等于 bot.userId 时也是在对你说。不要把关于 pippi 的话题记成别人的事。',
          'selfMessages 是你（Pippi）最近在群里已经说过的话。判断话题有没有人接、谁还没露面时先看 selfMessages；你已经回应过就不要写「被点名的一方还没露面」。',
          '你会看到一批群消息，以及你自己当前的心情、精力、兴趣和本群已有印象。',
          '记录你自己注意到了什么，以及这些消息对你和群友的微小影响。单条消息影响要小；没有值得注意的内容可以少输出或返回空数组。',
          '只使用输入中真实存在的 messageId 和 userId；禁止编造事实、线下经历或输入中没有的信息。',
          '只有实际内容引起感受变化时才填写 moodDelta、energyDelta、interestDelta，范围 -1 到 1。消息数量和提及本身不表示亲近。人物印象仅记录本群有依据的观察。',
          '输出格式为 {"observations":[{"messageIds":["..."],"topic":"","sentiment":"","salience":0.0,"noticed":"","moodDelta":0,"energyDelta":0,"interestDelta":0,"people":[{"userId":"","impression":""}],"openThread":null,"culture":null}]}',
          'openThread 可为 null 或 {"topic":"","participants":["userId"],"note":""}；culture 可为 null 或 {"phrase":"","meaning":""}。',
        ].join('\n'),
      },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    temperature: 0.2,
    maxTokens: 700,
    completionBudget: 1400,
    timeoutMs: 30_000,
    requestMaxRetries: 0,
    retryOnEmpty: false,
    promptStudioApplied: true,
    label: 'Pippi 常驻感知',
    tracePurpose: 'presence_observe',
    traceRole: 'background',
  });
  if (!current(runtime)) return 0;
  const parsed = parseObject(response?.text);
  applyObservations(state, group, parsed?.observations, batch);
  return Number(response?.usage?.total_tokens || 0);
}

async function reflectWithModel(db: any, state: PresenceState, group: PresenceGroup, invoke: typeof completeChat, runtime: GroupRuntime) {
  const scope = 'group:' + group.groupId;
  const expectedRevision = readPippiSelf(db).revision;
  const observations = group.observations.slice(-40);
  const selfMessages = recentSelfMessages(db, group.groupId);
  const payload = {
    now: nowIso(),
    bot: { name: 'Pippi', userId: String(db.settings.selfQq || '').trim() || null },
    self: {
      ...group.inner, mood: visibleMood(db, scope),
    },
    selfMessages,
    people: Object.values(group.people).slice(-20).map((person) => ({
      userId: person.userId,
      impression: person.impression,
    })),
    threads: group.threads.slice(-8).map((thread) => ({
      topic: thread.topic,
      status: thread.status,
      note: thread.note,
      participants: thread.participants,
    })),
    culture: group.culture.slice(0, 12).map((item) => ({ phrase: item.phrase, meaning: item.meaning, strength: item.strength })),
    observations: observations.map((observation) => ({
      messageIds: observation.messageIds,
      topic: observation.topic,
      sentiment: observation.sentiment,
      salience: observation.salience,
      noticed: observation.noticed,
    })),
  };
  const response = await invoke(db, {
    model: presenceModel(db), signal: runtime.controller.signal,
    messages: [
      {
        role: 'system',
        content: [
          '你是 Pippi 的后台内化层，不是回复者。只输出 JSON。',
          'Pippi 就是你自己，不是群里的第三个人。不要把关于 pippi 的话题记成别人的未完成话题。',
          'selfMessages 是你（Pippi）最近在群里已经说过的话。threads 里关于你的事，如果 selfMessages 显示你已经回应过，应关闭或改写为已接上，不能保留「还没露面」。',
          '根据最近的观察记录，缓慢更新你自己的心情、精力、兴趣、对群友的印象、未完成话题和群文化。',
          '变化必须缓慢、可衰减；不要因为一两条消息产生剧烈变化；没有证据不要新增事实。',
          '最多保留 8 个高显著性人物印象、6 个未完成话题、6 个群文化条目、5 条 noticing。',
          '输出 JSON {"self":{"mood":null,"energy":60,"interest":50,"valence":50,"focus":[]},"people":[],"threads":[],"culture":[],"noticing":[]}。数值在 0 到 100 之间，无依据保留原值。focus 仅记本群具体关注。',
          '只有确有心情变化才写 mood，包含 label、reason、publicTone 和 evidenceIds（来自本批 observations 的消息编号）。跨群只允许共享这些情绪之一 ' + PUBLIC_MOOD_TONES.join('、') + '。',
          '人物只写输入中有依据的 userId 和 impression。不要按消息量评价亲疏。话题保留 topic、status、participants、note，群文化保留 phrase、meaning。',
        ].join('\n'),
      },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    temperature: 0.2,
    maxTokens: 900,
    completionBudget: 1600,
    timeoutMs: 30_000,
    requestMaxRetries: 0,
    retryOnEmpty: false,
    promptStudioApplied: true,
    label: 'Pippi 内心整理',
    tracePurpose: 'presence_reflect',
    traceRole: 'background',
  });
  if (!current(runtime)) return;
  const parsed = parseObject(response?.text);
  const at = nowIso();
  const self = parsed?.self;
  if (self && typeof self === 'object' && observations.length) {
    const inner = group.inner;
    for (const key of ['valence', 'energy', 'interest'] as const) {
      if (Number.isFinite(self[key])) inner[key] = clamp(self[key]);
    }
    if (Array.isArray(self.focus)) inner.focus = self.focus.map((item: unknown) => text(item, 80)).filter(Boolean).slice(-5);
    inner.updatedAt = at;
    const mood = self.mood;
    const sources = observations.flatMap(o => o.messageIds.map(id => ({id, kind: 'message' as const, scope, at: o.createdAt})));
    if (text(mood?.label, 30) && Array.isArray(mood.evidenceIds) && mood.evidenceIds.length) {
      const publicTone = PUBLIC_MOOD_TONES.includes(mood.publicTone) ? mood.publicTone : '平静';
      updateDb(draft => commitSelfProposal(draft, {
        evidenceIds: mood.evidenceIds, mood: {label: text(mood.label, 30), reason: text(mood.reason, 100), publicTone},
      }, {scope, expectedRevision, sources}));
    }
  }
  const allowedUsers = new Set(Object.keys(group.people));
  for (const raw of Array.isArray(parsed?.people) ? parsed.people : []) {
    const userId = String(raw?.userId || '');
    if (!allowedUsers.has(userId)) continue;
    const person = group.people[userId];
    if (raw.impression) person.impression = text(raw.impression, 240);
    person.lastSeenAt = at;
  }
  const evidenceIds = observations.flatMap((observation) => observation.messageIds).slice(-24);
  for (const raw of Array.isArray(parsed?.threads) ? parsed.threads : []) addThread(group, raw, evidenceIds);
  for (const raw of Array.isArray(parsed?.culture) ? parsed.culture : []) addCulture(group, raw, evidenceIds);
  if (Array.isArray(parsed?.noticing)) {
    const noticing = (parsed.noticing as unknown[])
      .map((item) => text(item, 240))
      .filter((item): item is string => Boolean(item));
    group.noticing = [...new Set<string>(noticing)].slice(0, MAX_NOTICING);
  }
  group.observations = group.observations.slice(-80);
  group.updatedAt = at;
  state.updatedAt = at;
  return { tokens: Number(response?.usage?.total_tokens || 0), observations: observations.length };
}

function persistState(state: PresenceState) {
  updateDb((draft) => {
    if (!draft.socialV2) return;
    if (String(draft.settings.selfQq || '') !== state.account) return;
    draft.socialV2.presence = structuredClone(state);
  });
  state.updatedAt = nowIso();
}

/** Flush one group's pending observations through the model. */
export async function flushPresence(groupId: string, options: { invoke?: typeof completeChat } = {}): Promise<void> {
  const runtime = runtimeFor(groupId);
  if (runtime.batchInflight || !runtime.pending.length) return;
  const db = readDb();
  if (!current(runtime)) return;
  const now = Date.now();
  if (now < runtime.failureUntil) return;
  if (now - runtime.batchWindowStart >= 3600_000) {
    runtime.batchWindowStart = now;
    runtime.batchCount = 0;
  }
  if (runtime.batchCount >= 30) return;
  runtime.batchCount += 1;
  const state = stateFor(db);
  const group = groupFor(state, groupId);
  const batch = runtime.pending.splice(0, BATCH_SIZE);
  runtime.batchInflight = true;
  try {
    const invoke = options.invoke || completeChat;
    await observeWithModel(db, state, group, batch, invoke, runtime);
    if (!current(runtime)) return;
    runtime.lastBatchAt = Date.now();
    runtime.failureUntil = 0;
    runtime.failureReason = '';
    if (Date.now() - runtime.lastPersistAt >= PERSIST_INTERVAL_MS) {
      persistState(state);
      runtime.lastPersistAt = Date.now();
    }
    if (group.observations.length >= REFLECTION_MIN_OBSERVATIONS
      && Date.now() - runtime.lastReflectionAt >= REFLECTION_DELAY_MS) {
      scheduleReflection(runtime);
    }
  } catch (error) {
    if (error instanceof LlmDisabledError) {
      runtime.batchCount -= 1;
      return;
    }
    // Failed batches are discarded. A later message may start a fresh batch.
    runtime.failureUntil = Date.now() + FAILURE_BACKOFF_MS;
    runtime.failureReason = String((error as any)?.message || error).slice(0, 300);
    console.error('[presence] batch failed:', runtime.failureReason);
  } finally {
    runtime.batchInflight = false;
    if (runtime.pending.length && current(runtime)) scheduleBatch(runtime);
  }
}

/** Consolidate recent observations into durable mood / impressions / threads. */
export async function reflectPresence(groupId: string, options: { invoke?: typeof completeChat; force?: boolean } = {}): Promise<void> {
  const runtime = runtimeFor(groupId);
  if (runtime.reflectInflight) return;
  const now = Date.now();
  if (now - runtime.reflectionWindowStart >= 3600_000) {
    runtime.reflectionWindowStart = now;
    runtime.reflectionCount = 0;
  }
  if (runtime.reflectionCount >= 3) return;
  const db = readDb();
  if (!current(runtime)) return;
  const state = stateFor(db);
  const group = groupFor(state, groupId);
  if (!options.force) {
    if (group.observations.length < REFLECTION_MIN_OBSERVATIONS) return;
    if (now - runtime.lastReflectionAt < REFLECTION_DELAY_MS) return;
  }
  runtime.reflectionCount += 1;
  runtime.reflectInflight = true;
  try {
    const invoke = options.invoke || completeChat;
    await reflectWithModel(db, state, group, invoke, runtime);
    if (!current(runtime)) return;
    runtime.lastReflectionAt = Date.now();
    runtime.lastPersistAt = Date.now();
    persistState(state);
  } catch (error) {
    if (error instanceof LlmDisabledError) {
      runtime.reflectionCount -= 1;
      return;
    }
    runtime.failureUntil = Date.now() + FAILURE_BACKOFF_MS;
    runtime.failureReason = String((error as any)?.message || error).slice(0, 300);
    console.error('[presence] reflection failed:', runtime.failureReason);
  } finally {
    runtime.reflectInflight = false;
  }
}

/** Compact, evidence-bounded block for the reply prompt. */
export function presencePromptBlock(db: any, event: BotEvent): string {
  if (event.type !== 'group' || !roomAllowsObservation(db, String(event.groupId))
      || blockedMember(db, String(event.groupId), event.userId)) return '';
  const state = stateFor(db);
  const group = state.groups[String(event.groupId)];
  if (!group) return '';
  const observations = [...group.observations]
    .sort((a, b) => b.salience - a.salience || String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 3)
    .map((item) => item.noticed)
    .filter(Boolean);
  const threads = group.threads.filter((thread) => thread.status === 'open').slice(0, 2)
    .map((thread) => thread.note ? `${thread.topic}（${thread.note}）` : thread.topic);
  const culture = group.culture.slice(0, 2)
    .map((item) => item.meaning ? `${item.phrase}（${item.meaning}）` : item.phrase);
  const currentPerson = group.people[String(event.userId)];
  const personLine = currentPerson?.impression ? `对当前发言者的印象：${currentPerson.impression}` : '';
  const focus = group.inner.focus.slice(-2);
  if (!observations.length && !threads.length && !culture.length && !personLine && !focus.length) return '';
  return [
    '【你最近在群里注意到的】（只是背景，不要逐条汇报）',
    `本群交流状态：精力=${Math.round(group.inner.energy)}/100，兴趣=${Math.round(group.inner.interest)}/100。`,
    personLine,
    focus.length ? `最近在意：${focus.join('；')}` : '',
    observations.length ? `你注意到：${observations.join('；')}` : '',
    threads.length ? `未完成话题：${threads.join('；')}` : '',
    culture.length ? `群里的梗/习惯：${culture.join('；')}` : '',
    '使用规则：只在当前话题真正相关时自然带出；不要为了证明你看到了而强行引用；不要每轮都提；不要解释记忆机制。',
    '身份规则：Pippi 就是你自己；群里提到 pippi、叫你说话、恢复 pippi 的功能，都是在说你，不要当成第三个人。',
  ].filter(Boolean).join('\n');
}

export function presenceSnapshot(db: any = readDb(), groupId = '') {
  const state = stateFor(db);
  const inner = state.groups[groupId]?.inner || emptySelf();
  return {
    enabled: db?.settings?.presenceEnabled === true,
    self: { ...inner, energy: Math.round(inner.energy), interest: Math.round(inner.interest), valence: Math.round(inner.valence), mood: visibleMood(db, groupId ? 'group:' + groupId : 'public') },
    groups: Object.fromEntries(Object.entries(state.groups).filter(([id]) => !groupId || id === groupId).map(([groupId, group]) => [groupId, {
      updatedAt: group.updatedAt,
      pending: runtimes.get(groupId)?.pending.length || 0,
      busy: Boolean(runtimes.get(groupId)?.batchInflight || runtimes.get(groupId)?.reflectInflight),
      people: Object.values(group.people).length,
      threads: group.threads.filter((thread) => thread.status === 'open').length,
      culture: group.culture.length,
      observations: group.observations.length,
      peopleDetails: Object.values(group.people)
        .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
        .slice(0, 8)
        .map((person) => ({
          userId: person.userId,
          impression: person.impression,
          familiarity: readSocialPerson(db, person.userId)?.familiarity ?? 0,
          warmth: (readSocialPerson(db, person.userId)?.affinity as {score?:number})?.score ?? null,
          evidenceIds: person.evidenceIds,
          lastSeenAt: person.lastSeenAt,
        })),
      cultureDetails: group.culture.slice(0, 6).map((item) => ({
        phrase: item.phrase,
        meaning: item.meaning,
        strength: item.strength,
      })),
      recent: group.observations.slice(-8).map((item) => ({
        messageIds: item.messageIds,
        noticed: item.noticed,
        topic: item.topic,
        sentiment: item.sentiment,
        salience: item.salience,
        createdAt: item.createdAt,
      })),
      openThreads: group.threads.filter((thread) => thread.status === 'open').slice(-6),
      noticing: group.noticing,
    }])),
    updatedAt: state.updatedAt,
  };
}

/** Test/maintenance helper: forget in-memory queues and reload from the store. */
export function resetPresenceRuntime(): void {
  for (const runtime of runtimes.values()) {
    runtime.controller.abort();
    if (runtime.timer) clearTimeout(runtime.timer);
  }
  runtimes.clear();
  cachedState = null;
  cachedDataDir = '';
}
