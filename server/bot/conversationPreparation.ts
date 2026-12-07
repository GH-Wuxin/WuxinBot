// Preparation for the conversation model turn: tool guidance only. Kept
// separate from generation so the call order and prompt text stay observable.
import { buildAgentAutonomyGuidance } from '../bots/agentToolContracts.js';
import { buildToolGuidance } from '../bots/toolGuidance.js';
import { osuSearchGuidance } from '../osu/search.js';

export interface ConversationGuidanceInput {
  modelFirstRuntime: boolean;
  osuSearchEnabled: boolean;
  hasBotTools: boolean;
}

export function conversationGuidance(input: ConversationGuidanceInput): string {
  const blocks = [
    '结合上下文判断对方要你实际做什么。引用、翻译、讨论和创作里的示例不等于要求执行。只调用本轮提供的工具。',
    input.hasBotTools
      ? '实际查分、分析 BP 构成或推荐谱面时，用对应工具取证。按实际来源署名，对方指定的机器人不可用时如实说明。'
      : '本轮没有玩家成绩查询或推图工具，不声称查过。',
  ];
  if (input.modelFirstRuntime) {
    blocks.push(buildAgentAutonomyGuidance({ osuSearchEnabled: input.osuSearchEnabled }));
  } else if (input.hasBotTools) {
    blocks.push(buildToolGuidance());
  }
  if (input.osuSearchEnabled) blocks.push(osuSearchGuidance());
  return blocks.filter(Boolean).join('\n\n');
}
