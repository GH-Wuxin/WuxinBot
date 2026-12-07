import type { BotEvent } from '../types.js';
import type { readDb } from '../store.js';
import type { LlmTool, LlmToolCall, ToolResult } from '../bots/types.js';
import { relevantPlayersSkillBlock } from '../bots/skills.js';
import { TOPIC_ENTRIES, MOD_ANALYSIS_ENTRIES, buildOsuTopicKnowledge, buildModKnowledge } from '../osu/knowledge/index.js';
import { decideKbEnabled, retrieveKnowledgeForPrompt } from './knowledgeBase.js';
import { formatPromptKnowledgeBlocks, toPromptBlocks } from './kbPrompt.js';
import { tokenSaving } from './tokenSaving.js';

type Db = ReturnType<typeof readDb>;
type Args = Record<string, unknown>;
interface ReferenceTool {
  tool: LlmTool;
  execute(db: Db, call: LlmToolCall): ToolResult;
}

function reference(
  name: string, description: string, properties: Record<string, unknown>, required: string[],
  read: (db: Db, args: Args) => string | undefined,
): ReferenceTool {
  return {
    tool: { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } },
    execute(db, call) {
      const unavailable = { toolCallId: call.id, ok: false, error: 'reference_unavailable', content: '参数无效或当前没有可读的记录。' };
      if (tokenSaving(db)) return unavailable;
      let args: Args;
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { return unavailable; }
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => !Object.hasOwn(properties, key))) return unavailable;
      const content = read(db, args);
      return content ? { toolCallId: call.id, ok: true, content, metadata: { provider: 'local_reference' } } : unavailable;
    },
  };
}

const topics = TOPIC_ENTRIES.map(entry => entry.id);
const mods = Object.keys(MOD_ANALYSIS_ENTRIES);
const rules = reference('read_osu_reference', '按需查本地 osu! 规则、术语和 Mod 说明。组合 Mod 分开填。',
  { sections: { type: 'array', items: { type: 'string', enum: [...topics, ...mods] } } }, ['sections'],
  (_db, { sections }) => {
    if (!Array.isArray(sections) || !sections.every(id => topics.includes(id) || mods.includes(id))) return;
    return [buildOsuTopicKnowledge(sections), buildModKnowledge(sections.filter(id => mods.includes(id)))].filter(Boolean).join('\n\n');
  });

const modes = ['osu', 'taiko', 'fruits', 'mania'];
const collections = ['osu_domain', 'wuxin_self', 'community_style'] as const;

export function conversationReferenceTools(db: Db, event: BotEvent): ReferenceTool[] {
  if (tokenSaving(db)) return [];
  const result = [rules];
  const participants = new Set([event.userId, ...(event.atTargets || [])]);
  if (db.skillStore?.records?.some(record => participants.has(String(record.userId)))) {
    result.push(reference('read_skill_snapshot', '回看当前发言者和本条明确 @ 的玩家的旧技能印象。实时数据请另查。',
      { mode: { type: 'string', enum: modes } }, [], (current, { mode }) => {
        if (mode !== undefined && (typeof mode !== 'string' || !modes.includes(mode))) return;
        return relevantPlayersSkillBlock({
          records: current.skillStore?.records || [],
          userId: event.userId, mentionedQqs: event.atTargets, mode: typeof mode === 'string' ? mode : undefined,
          maxRecords: event.type === 'group' ? 3 : 1,
        });
      }));
  }

  const scope = { groupId: event.groupId, messageType: event.type };
  if (decideKbEnabled({ ...scope, settings: db.settings.kb }).enabled) {
    result.push(reference('read_local_knowledge', '按主题查当前会话可见的本地资料。当前开关和权限以 inspect_capabilities 为准。',
      { collection: { type: 'string', enum: collections }, query: { type: 'string' } }, ['collection', 'query'],
      (current, { collection, query }) => {
        const kind = collections.find(value => value === collection);
        if (!kind || typeof query !== 'string' || !query.trim()) return;
        // A group reply is visible to everyone, including when the caller is the owner.
        const isOwner = event.type === 'private' && !!current.settings.ownerQq && event.userId === String(current.settings.ownerQq);
        const found = retrieveKnowledgeForPrompt({
          ...scope, settings: current.settings.kb, scene: 'casual', text: query.trim().slice(0, 250),
          permissions: { isOwner, isAdmin: isOwner },
        }, { kind, reason: 'model_tool_call' });
        return formatPromptKnowledgeBlocks(toPromptBlocks(found.blocks, found.route));
      }));
  }
  return result;
}
