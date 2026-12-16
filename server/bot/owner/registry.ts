// Every callable /w action has an explicit handler. Desktop-only operations
// must not have an execution path here.
import type { OwnerHandler, OwnerHandlerKey } from './types.js';
import { ownerAffinityHandler, ownerAffinityRankHandler, ownerDirectiveHandler } from './social.js';
import { ownerHelpHandler, ownerMyHandler } from './help.js';
import {
  ownerExpHandler,
  ownerLvHandler,
  ownerMeHandler,
  ownerNickHandler,
  ownerStyleHandler,
  ownerTopHandler,
} from './experience.js';
import { ownerProfileHandler } from './profile.js';
import { ownerGroupHandler, ownerGroupSettingsHandler } from './group.js';
import {
  ownerModelHandler,
  ownerRemoteHandler,
  ownerPauseHandler,
  ownerPingHandler,
  ownerRecalcHandler,
  ownerRefreshHandler,
} from './system.js';
import { ownerSummarizeHandler, ownerWhyHandler } from './conversation.js';
import { ownerOsuHandler } from './osu.js';
import { ownerMemberPolicyHandler } from './memberPolicy.js';
import {
  ownerInfoHandler,
  ownerPlayerUpdateHandler,
  ownerSkillFeedbackHandler,
  ownerSkillHandler,
} from './skill.js';

export const OWNER_HANDLER_REGISTRY: Record<OwnerHandlerKey, OwnerHandler> = {
  affinity: ownerAffinityHandler,
  affinityRank: ownerAffinityRankHandler,
  ownerDirective: ownerDirectiveHandler,
  lv: ownerLvHandler,
  exp: ownerExpHandler,
  top: ownerTopHandler,
  nick: ownerNickHandler,
  style: ownerStyleHandler,
  me: ownerMeHandler,
  memberPolicy: ownerMemberPolicyHandler,
  profile: ownerProfileHandler,
  groupAdd: ownerGroupHandler,
  groupProfileShow: ownerGroupHandler,
  groupProfileEdit: ownerGroupHandler,
  rate: ownerGroupSettingsHandler,
  cooldown: ownerGroupSettingsHandler,
  mode: ownerGroupSettingsHandler,
  status: ownerGroupSettingsHandler,
  modelShow: ownerModelHandler,
  modelSet: ownerModelHandler,
  summarize: ownerSummarizeHandler,
  pause: ownerPauseHandler,
  resume: ownerPauseHandler,
  why: ownerWhyHandler,
  help: ownerHelpHandler,
  ping: ownerPingHandler,
  my: ownerMyHandler,
  recalc: ownerRecalcHandler,
  refresh: ownerRefreshHandler,
  info: ownerInfoHandler,
  playerUpdate: ownerPlayerUpdateHandler,
  skill: ownerSkillHandler,
  skillFeedback: ownerSkillFeedbackHandler,
  llm: ownerRemoteHandler,
  tasks: ownerRemoteHandler,
  stop: ownerRemoteHandler,
  health: ownerRemoteHandler,
  draw: ownerGroupSettingsHandler,
  image: ownerGroupSettingsHandler,
  'osu.help': ownerHelpHandler,
  'osu.bind': ownerOsuHandler,
  'osu.clear.bind': ownerOsuHandler,
  'osu.clear.cooldown': ownerOsuHandler,
  'osu.clear.recommend': ownerOsuHandler,
  'osu.clear.cache': ownerOsuHandler,
};
