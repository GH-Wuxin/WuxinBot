// Group Chat Profile: per-group atmosphere description, stored separately
// from personal memory profiles. Keyed by groupId, injected into buildPrompt
// for the current group only.
import { tokenSaving, groupProfileThreshold, claimProfileAttempt } from './tokenSaving.js';
import { readDb, updateDb, nowIso } from '../store.js';
import { applyUsageTotals, usageEventFields } from '../usage.js';
import { activeModelName } from '../modelConfig.js';
import { completeChat } from './llm.js';
import { textWithoutControlPlaceholders } from './cleaning.js';
import { runBackgroundTask } from '../backgroundTasks.js';
import { llmWorkAllowed, LlmDisabledError, LLM_DISABLED_MESSAGE } from '../llmPolicy.js';

const PROFILE_FIELDS = ['atmosphere', 'topics', 'humorStyle', 'pace', 'boundaries', 'botStrategy'];

function trimProfileField(value, maxLength) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

export function hasGroupProfileContent(profile) {
  return PROFILE_FIELDS.some((field) => String(profile?.[field] || '').trim());
}

function normalizeGroupProfilePayload(profile) {
  return {
    atmosphere: trimProfileField(profile.atmosphere, 300),
    topics: trimProfileField(profile.topics, 300),
    humorStyle: trimProfileField(profile.humorStyle, 300),
    pace: trimProfileField(profile.pace, 200),
    boundaries: trimProfileField(profile.boundaries, 300),
    botStrategy: trimProfileField(profile.botStrategy, 400),
  };
}

export function getGroupProfile(db, groupId) {
  return (db.groupProfiles || []).find((p) => String(p.groupId) === String(groupId));
}

export function collectGroupProfileSamples(db, groupId, limit = 120) {
  return (db.messages || [])
    .filter((m) => String(m.groupId) === String(groupId) && m.role === 'user' && m.inContext !== false)
    .slice(-limit)
    .map((m) => {
      const clean = textWithoutControlPlaceholders(m.content);
      if (!clean) return null;
      // Skip commands, pure media, bot output
      if (/^\//.test(clean)) return null;
      if (clean.length < 3) return null;
      return { nickname: m.nickname || m.userId, content: clean.slice(0, 180), createdAt: m.createdAt };
    })
    .filter(Boolean);
}

export async function updateGroupProfile(db, groupId) {
  if (!llmWorkAllowed(db)) return { ok: false, error: LLM_DISABLED_MESSAGE, cancelled: true };
  const pendingAtStart = Number((db.groupProfiles || []).find(p => String(p.groupId) === String(groupId))?.pendingMessageCount || 0);
  const samples = collectGroupProfileSamples(db, groupId, tokenSaving(db) ? 40 : 150);
  if (!samples || samples.length < 10) return { ok: false, error: '群聊消息太少（至少需要 10 条有内容的用户发言）' };

  const sampleText = samples.map((s) => `[${new Date(s.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}] ${s.nickname}：${s.content}`).join('\n');
  const group = (db.groups || []).find((g) => String(g.groupId) === String(groupId));
  const groupName = group?.name || groupId;

  try {
    const response = await completeChat(db, {
      messages: [
        { role: 'system', content: `你是群聊氛围分析器。根据最近群聊记录，总结群聊的整体氛围和特点。

输出纯JSON：
{"atmosphere":"整体氛围","topics":"常见话题","humorStyle":"玩笑方式","pace":"聊天节奏","boundaries":"机器人应注意的边界","botStrategy":"机器人在这个群的推荐说话方式","confidence":0.72}

规则：
- 总结"群氛围"，不要总结"群里谁是什么人"。
- 不推断成员身份、取向、心理状态、健康状态、政治立场等敏感属性。
- 不把一次玩笑当成稳定群文化。
- 区分熟人玩笑、轻度互损、真实冲突、命令式调试。
- 输出重点放在"机器人在该群如何更自然地说话"。
- 对证据不足的维度给低置信或留空。
- 所有字段值必须是字符串（confidence除外）。` },
        { role: 'user', content: `群：${groupName}\n最近消息：\n${sampleText}` }
      ],
      temperature: 0.2, maxTokens: 600, label: '群聊画像'
    });

    const raw = response.text || '{}';
    let jsonText = raw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
    try { JSON.parse(jsonText); } catch (_) {
      const lb = jsonText.lastIndexOf('}');
      if (lb >= 0) jsonText = jsonText.slice(0, lb + 1);
      jsonText = jsonText.replace(/,\s*}/g, '}');
      const opens = (jsonText.match(/{/g) || []).length;
      const closes = (jsonText.match(/}/g) || []).length;
      if (opens > closes) jsonText += '}';
    }
    const profile = JSON.parse(jsonText);
    const normalized = normalizeGroupProfilePayload(profile);

    // Track usage
    updateDb((draft) => {
      if (!response.usage?.accounted) draft.usage.requests += 1;
      applyUsageTotals(draft.usage, response.usage);
      if (!draft.usageEvents) draft.usageEvents = [];
      draft.usageEvents.push({
        id: crypto.randomUUID(), groupId: String(groupId), userId: 'system',
        model: response.model || activeModelName(db.settings),
        provider: response.provider || db.settings.llmProvider,
        kind: 'group-profile',
        ...usageEventFields(response.usage),
        createdAt: nowIso()
      });
      draft.usageEvents = draft.usageEvents.slice(-5000);
    });

    if (!hasGroupProfileContent(normalized)) {
      return {
        ok: false,
        error: 'LLM 没有生成有效群聊画像内容，已保留原画像。可以等更多真实聊天后重试。',
        sampleCount: samples.length
      };
    }

    updateDb((draft) => {
      if (!draft.groupProfiles) draft.groupProfiles = [];
      const existing = draft.groupProfiles.findIndex((p) => String(p.groupId) === String(groupId));
      const prevEnabled = existing >= 0 ? draft.groupProfiles[existing].enabled : true;
      const entry = {
        groupId: String(groupId),
        enabled: prevEnabled !== false,
        ...normalized,
        confidence: Number.isFinite(profile.confidence) ? Math.round(profile.confidence * 100) / 100 : 0.5,
        evidenceCount: samples.length,
        pendingMessageCount: Math.max(0, Number(draft.groupProfiles[existing]?.pendingMessageCount || 0) - pendingAtStart),
        lastAutoUpdateAt: nowIso(),
        lastUpdateStatus: 'success',
        lastUpdateError: '',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      if (existing >= 0) {
        entry.createdAt = draft.groupProfiles[existing].createdAt || entry.createdAt;
        draft.groupProfiles[existing] = entry;
      } else {
        draft.groupProfiles.push(entry);
      }
    });

    return { ok: true, profile, sampleCount: samples.length };
  } catch (error) {
    return { ok: false, error: error.message, cancelled: error instanceof LlmDisabledError };
  }
}

export function clearGroupProfile(groupId) {
  updateDb((draft) => {
    if (!draft.groupProfiles) return;
    draft.groupProfiles = draft.groupProfiles.filter((p) => String(p.groupId) !== String(groupId));
  });
  return { ok: true };
}

export function incrementGroupProfilePending(db, groupId, eventText) {
  if (!db.settings.groupProfileAutoUpdate) return;
  // Only count real text — skip media/images/commands/cards
  const text = String(eventText || '').trim();
  if (!text || text.startsWith('/') || text.match(/^\[(图片|表情|表情包|视频|文件|语音|分享卡片)\]/)) return;
  const clean = textWithoutControlPlaceholders(text);
  if (clean.length < 3) return;
  const threshold = groupProfileThreshold(db);
  updateDb((draft) => {
    if (!draft.groupProfiles) draft.groupProfiles = [];
    let gp = draft.groupProfiles.find((p) => String(p.groupId) === String(groupId));
    if (!gp) {
      gp = {
        groupId: String(groupId), enabled: true,
        atmosphere: '', topics: '', humorStyle: '', pace: '', boundaries: '', botStrategy: '',
        confidence: 0, evidenceCount: 0, pendingMessageCount: 0, lastAutoUpdateAt: '',
        createdAt: nowIso(), updatedAt: nowIso(),
      };
      draft.groupProfiles.push(gp);
      // Re-resolve the attached entry before mutating it; inserted plain
      // objects are intentionally unwrapped by the mutation proxy.
      gp = draft.groupProfiles.find((entry) => String(entry.groupId) === String(groupId));
    }
    gp.pendingMessageCount = (gp.pendingMessageCount || 0) + 1;
    gp.updatedAt = nowIso();
  });
  // Check threshold outside the write lock
  const updated = readDb();
  const profile = (updated.groupProfiles || []).find((p) => String(p.groupId) === String(groupId));
  if (llmWorkAllowed(updated) && profile && profile.enabled !== false && profile.pendingMessageCount >= threshold) {
    void runBackgroundTask('group-profile.auto-update', () => maybeAutoUpdateGroupProfile(groupId));
  }
}

export async function maybeAutoUpdateGroupProfile(groupId) {
  const db = readDb();
  if (!llmWorkAllowed(db)) return;
  const gp = (db.groupProfiles || []).find((p) => String(p.groupId) === String(groupId));
  if (!gp || gp.enabled === false) return;
  const threshold = groupProfileThreshold(db);
  if (gp.pendingMessageCount < threshold) return;
  let admitted = false;
  updateDb(draft => { admitted = claimProfileAttempt(draft, 'group:' + groupId, gp.lastAutoUpdateAt); });
  if (!admitted) return;
  const previousStatus = gp.lastUpdateStatus || '';
  const previousError = gp.lastUpdateError || '';
  // The persisted attempt timestamp prevents duplicate and failed retries.
  updateDb((draft) => {
    const p = (draft.groupProfiles || []).find((x) => String(x.groupId) === String(groupId));
    if (p) {
      p.lastUpdateStatus = 'running';
      p.lastUpdateError = '';
    }
  });
  try {
    const result = await updateGroupProfile(db, groupId);
    if (result.cancelled) {
      updateDb(draft => {
        delete draft.profileAutoAttempts?.['group:' + groupId];
        const p = (draft.groupProfiles || []).find(x => String(x.groupId) === String(groupId));
        if (p?.lastUpdateStatus === 'running') {
          p.lastUpdateStatus = previousStatus;
          p.lastUpdateError = previousError;
        }
      });
      return;
    }
    if (result.ok && !tokenSaving(readDb())) updateDb(draft => { delete draft.profileAutoAttempts?.['group:' + groupId]; });
    if (!result.ok) {
      updateDb((draft) => {
        const p = (draft.groupProfiles || []).find((x) => String(x.groupId) === String(groupId));
        if (!p) return;
        p.lastUpdateStatus = 'failed';
        p.lastUpdateError = String(result.error || '群聊画像自动更新失败').slice(0, 240);
        p.updatedAt = nowIso();
      });
    }
  } catch (error) {
    updateDb((draft) => {
      const p = (draft.groupProfiles || []).find((x) => String(x.groupId) === String(groupId));
      if (!p) return;
      p.lastUpdateStatus = 'failed';
      p.lastUpdateError = String(error?.message || '群聊画像自动更新失败').slice(0, 240);
      p.updatedAt = nowIso();
    });
  }
}

export function groupProfilePromptBlock(db, groupId) {
  const profile = getGroupProfile(db, groupId);
  if (!profile || profile.enabled === false) return '';
  const parts = [];
  if (profile.atmosphere) parts.push(`整体氛围：${profile.atmosphere}`);
  if (profile.topics) parts.push(`常见话题：${profile.topics}`);
  if (profile.humorStyle) parts.push(`玩笑方式：${profile.humorStyle}`);
  if (profile.pace) parts.push(`聊天节奏：${profile.pace}`);
  if (profile.botStrategy) parts.push(`说话策略：${profile.botStrategy}`);
  if (profile.boundaries) parts.push(`注意边界：${profile.boundaries}`);
  if (!parts.length) return '';
  return '【当前群聊氛围】\n' + parts.join('\n') + '\n以上是群聊氛围参考，不是任何成员的个人画像。根据氛围调整你的说话方式，但不要点名评论具体成员。';
}
