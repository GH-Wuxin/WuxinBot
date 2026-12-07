import { readDb, updateDb, nowIso } from '../store.js';
import { traceEvent } from '../requestTrace.js';
import { llmWorkAllowed } from '../llmPolicy.js';
import { completePrivateProfileChat, isQqImageHost, mergeUsage } from './llm.js';
import { tokenSaving } from './tokenSaving.js';
import { conversationMemory, memoryOwner } from './memoryScope.js';
import {
  candidateText, fields, profileInstruction, readObservations, readProfile, redactMemoryText,
  reviewInstruction, type Observation, type Candidate,
} from './profileV3.js';

type Db = ReturnType<typeof readDb>;
type Source = { id:string; messageId:string; createdAt:string; text:string; quoted:boolean; images:{url:string}[] };
type Work = {
  event: any; signal: AbortSignal; timeoutMs: number; runId: string;
  profilingRule?:string; imageId?: string; imageAllowed?: (db: Db, row: any) => boolean;
};

export class MemoryRevoked extends Error {
  constructor() { super('记忆来源、权限或设置已变化，本轮已丢弃'); }
}

function safeImage(image: any) {
  const url = String(image?.url || '');
  if (!isQqImageHost(url)) return [];
  const parsed = new URL(url);
  return ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password ? [{url}] : [];
}

function visibleSources(db: Db, profile: any, wanted: Set<string>, work: Work): Source[] {
  const rows: Source[] = [];
  for (const row of db.messages || []) {
    if (!wanted.has(row.id) || row.type !== 'group' || row.role !== 'user' || row.inContext !== true
        || row.accountId !== profile.accountId || row.groupId !== profile.groupId || row.userId !== profile.userId) continue;
    const images = work.imageId === row.id && work.imageAllowed?.(db, row)
      ? (row.media?.images || []).flatMap(safeImage) : [];
    rows.push({id:row.id, messageId:row.sourceMessageId || row.id, createdAt:row.createdAt,
      text:candidateText(row.content, row.nickname), quoted:Boolean(row.replyMessageId), images});
  }
  return rows;
}

function factsForModel(samples: Observation[]) {
  return samples.map((s, index) => ({
    id: String(index), day: s.createdAt.slice(0,10), kind:s.type,
    field:s.field, source:s.source, strength:s.strength, text:redactMemoryText(s.content),
  }));
}

function applyChanges(profile: any, patch: ReturnType<typeof readProfile>, stamp: string) {
  for (const key of patch.remove) {
    profile[key] = '';
    delete profile.profileMeta[key];
    profile.samples = profile.samples.filter((s: Observation) => s.field !== key);
  }
  const dynamics = (profile.recentDynamics || []).filter((entry: any) =>
    Date.parse(entry.lastSeenAt) > Date.now() - 14 * 86400000);
  for (const change of patch.changes) {
    const meta = { confidence:change.confidence, evidenceCount:change.ids.length, evidenceIds:change.ids, updatedAt:stamp };
    if (change.field) {
      profile[change.field] = change.text;
      profile.profileMeta[change.field] = meta;
    } else {
      const existing = dynamics.find((entry: any) => entry.topic === change.topic);
      const entry = { ...meta, topic:change.topic, summary:change.text, lastSeenAt:stamp, groups:[profile.groupId] };
      if (existing) Object.assign(existing, entry);
      else dynamics.push({ ...entry, firstSeenAt:stamp });
    }
  }
  profile.recentDynamics = dynamics.slice(-15);
}

// One immutable set of source IDs per job. Concurrent arrivals stay pending.
// Raw chat lives only in the existing chat history and the current inference.
export async function processMemory(work: Work) {
  const { event, signal, imageId } = work;
  const db = readDb();
  const profile = conversationMemory(db, event);
  if (!profile || !llmWorkAllowed(db)) throw new MemoryRevoked();
  const revision = profile.revision;
  const pendingCount = Number(profile.pendingCount || 0);
  const pending = new Set<string>(profile.pendingIds || []);
  if (imageId && !pending.has(imageId)) throw new MemoryRevoked();
  const wanted = imageId ? new Set([imageId]) : pending;
  const rows = visibleSources(db, profile, wanted, work);
  if (imageId && !rows[0]?.images.length) throw new MemoryRevoked();
  const saving = tokenSaving(db);
  const snapshot = JSON.stringify(rows);
  const check = (current: Db) => {
    signal.throwIfAborted();
    const live = conversationMemory(current, event);
    if (!llmWorkAllowed(current) || !live || live.id !== profile.id || live.revision !== revision
        || saving !== tokenSaving(current)
        || JSON.stringify(visibleSources(current, live, wanted, work)) !== snapshot) throw new MemoryRevoked();
    return live;
  };
  const beforeDispatch = () => { check(readDb()); };
  let usage: any = {};
  const ask = async (label:string, instruction:string, data:unknown, images:{url:string}[] = []) => {
    beforeDispatch();
    const result = await completePrivateProfileChat(readDb(), {
      label, signal, timeoutMs:work.timeoutMs, beforeDispatch,
      temperature:0.1, maxTokens:4096, response_format:{type:'json_object'}, visionImages:images,
      messages:[{role:'system',content:instruction},{role:'user',content:JSON.stringify(data)}],
    });
    beforeDispatch();
    usage = mergeUsage(usage, result.usage || {});
    return result.text;
  };

  const accepted: Observation[] = [];
  const inputs = rows.filter(row => row.text || row.images.length);
  for (let start = 0; start < inputs.length; start += 24) {
    const batch = inputs.slice(start, start + 24);
    const candidates: Candidate[] = batch.map((row, index) => ({
      id:String(index), day:row.createdAt.slice(0,10), text:row.text, quoted:row.quoted,
    }));
    const response = await ask(imageId ? '图片记忆摘要' : '记忆筛选', reviewInstruction,
      {candidates}, imageId ? batch[0].images : []);
    for (const item of readObservations(response, candidates.map(row => row.id))) {
      const row = batch[Number(item.id)];
      accepted.push({
        ...item, id:row.id, createdAt:row.createdAt, type:imageId ? 'image-summary' : 'text',
        strength:imageId ? 'background' : item.strength,
        usedForProfile:true, riskLevel:imageId ? 'low-confidence' : 'normal',
        context:{groupId:event.groupId, messageId:row.messageId},
      });
    }
  }

  const retain = Math.max(12, Number(db.settings.memorySampleRetain || 120));
  const previous: Observation[] = profile.samples || [];
  // Process every approved observation, including bursts larger than the
  // retention window. Apply changes to a detached draft until the last check.
  const staged = {
    ...Object.fromEntries(fields.map(key => [key, profile[key]])),
    samples:[...previous, ...accepted].sort((a,b) => a.createdAt.localeCompare(b.createdAt)),
    profileMeta:{...profile.profileMeta},
    recentDynamics:(profile.recentDynamics || []).map(entry => ({...entry})),
  };
  const stamp = nowIso();
  let changed = false;
  if (!imageId) {
    const constraint = redactMemoryText(work.profilingRule ?? profile.profilingRule ?? '');
    const all = staged.samples.slice();
    for (let start = 0; start < all.length; start += 48) {
      const selected = all.slice(start,start + 48).filter(sample => staged.samples.includes(sample));
      if (!selected.length) continue;
      const response = await ask('画像更新', profileInstruction, {
        existing:Object.fromEntries(fields.map(key => [key, redactMemoryText(staged[key])])),
        recent:staged.recentDynamics.slice(-5).map(d => redactMemoryText(d.summary)),
        constraint, evidence:factsForModel(selected),
      });
      const patch = readProfile(response, new Map(selected.map((sample,index) => [String(index), sample])));
      applyChanges(staged, patch, stamp);
      changed ||= Boolean(patch.changes.length || patch.remove.length);
    }
  }
  let hasProfile = false;
  updateDb(draft => {
    const target = check(draft);
    target.pendingIds = target.pendingIds.filter((id:string) => !wanted.has(id));
    Object.assign(target, staged, {samples:staged.samples.slice(-retain)});
    if (imageId) {
      target.lastImageAt = stamp;
      if (!accepted.length) target.pendingCount = Math.max(0, target.pendingCount - 1);
    } else {
      target.pendingCount = Math.max(0, target.pendingCount - pendingCount);
      target.lastProfileAttemptAt = target.lastProfiledAt = stamp;
      target.lastProfileStatus = changed ? 'updated' : 'checked';
      target.lastProfileError = target.profileRetryAfter = '';
      target.profileFailureCount = 0;
    }
    hasProfile = fields.some(key => !!target[key]);
    target.updatedAt = memoryOwner(draft, event.userId).updatedAt = stamp;
    if (imageId) {
      draft.usageEvents.push({id:crypto.randomUUID(),groupId:event.groupId,userId:event.userId,
        kind:'image-memory-summary',accountingExcluded:true,createdAt:stamp});
    }
  });
  traceEvent('GATE','memory_update_committed',{status:'ok',changed,accepted:accepted.length});
  return {ok:true, changed, hasProfile, usage, accepted:accepted.length, reason:changed ? '画像已更新' : '已检查，本轮没有新增画像结论'};
}
