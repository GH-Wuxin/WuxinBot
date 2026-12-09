// Core type definitions for the QQ AI ChatBot project.
// These describe the shapes that flow through processIncoming(),
// the database, and the LLM layer. Not exhaustive — only covers
// the high-traffic structures that have caused bugs when mis-assumed.
import type { KnowledgeBaseSettings } from './bot/knowledgeTypes.js';
import type { OwnerDirective, SocialState } from './bot/social/types.js';
import type { MessageSource, MessageDeliveryFacts } from './messageProvenance.js';

// ── Incoming event (produced by oneBotToInternal) ──

export interface BotEvent {
  accountId?: string;
  replyToCurrentMessage?: boolean;
  source: 'onebot' | 'gui' | 'pippi-activity';
  type: 'group' | 'private';
  messageId: string;
  groupId: string;
  userId: string;
  nickname: string;
  text: string;            // normalized by cleaning.ts
  atTargets: string[];
  images?: { type: 'image'; url?: string; file?: string }[];
  replyMessageId?: string;
  receivedAtMs?: number;
  quotedMessage?: {
    messageId: string;
    text: string;
    images: { type: 'image'; url?: string; file?: string }[];
    userId?: string;
    nickname?: string;
    verified?: boolean;
    isSelf?: boolean;
    scope?: string;
    accountId?: string;
    originModule?: string;
    deliveryOutcome?: string;
  };
  senderRole?: 'owner' | 'admin' | 'member';
  raw?: Record<string, unknown>;
}

// ── Reply decision ──

export interface ReplyDecision {
  shouldReply: boolean;
  reason: string;
  inContext?: boolean;
}

// ── Database (data/db.json shape) ──

export interface DbSettings {
  globalPaused: boolean;
  llmEnabled?: boolean;
  socialV2Enabled?: boolean;
  tokenSavingMode?: boolean;
  presenceEnabled?: boolean;
  socialMaxAssessmentsPerHour?: number;
  apiKey: string;
  apiBaseUrl: string;
  deepseekApiKey?: string;
  deepseekApiBaseUrl?: string;
  codexExecutable?: string;
  codexModel?: string;
  codexReasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  codexTimeoutMs?: number;
  codexFallbackEnabled?: boolean;
  codexFallbackProvider?: 'deepseek' | 'openai-compatible';
  codexFallbackModel?: string;
  model: string;
  visionMode?: 'auto' | 'on' | 'off';
  visionImageTransport?: 'auto' | 'url' | 'data';
  visionMaxImages?: number;
  visionMaxImageBytes?: number;
  visionImageTimeoutMs?: number;
  visionMemoryEnabled?: boolean;
  visionMemoryPureImagePolicy?: 'off' | 'important' | 'all';
  temperature: number;
  maxTokens: number;
  contextLimit: number;
  ownerPrivateContextCharBudget: number;
  groupContextSearchEnabled?: boolean;
  groupContextSearchPoolSize?: number;
  groupContextSearchMaxExtra?: number;
  groupContextSearchCharBudget?: number;
  botNames: string;
  personalityPrompt: string;
  /** Optional edits to built-in Pippi prompt layers; missing keys retain source defaults. */
  personaPromptSections?: Record<string, string>;
  /** Optional per-module personality additions appended to the system prompt. */
  personaModulePrompts?: Record<string, string>;
  baselinePersonalityPrompt?: string;
  stickerPolicy?: {
    mode?: 'off' | 'dry-run' | 'live';
    groupIds?: string[];
    groupCooldownSec?: number;
    userCooldownSec?: number;
    hourlyLimit?: number;
    dailyLimit?: number;
    userDailyLimit?: number;
    duplicateStickerCooldownSec?: number;
  };
  oneBotHttpUrl: string;
  oneBotWsUrl: string;
  oneBotAccessToken: string;
  ownerQq: string;
  selfQq: string;
  externalBotQqs?: string;
  adminPassword: string;
  osuSearchEnabled?: boolean;
  pippiActivityEnabled?: boolean;
  pippiActivityDailyTokens?: number;
  pippiActivityMaxWakes?: number;
  pippiActivityForumIds?: number[];
  enableAutoModel: boolean;
  /** Agent Runtime V2 is default; set legacy or env PIPPI_AGENT_RUNTIME_MODE=legacy for rollback. */
  agentRuntimeMode?: 'legacy' | 'model_first';
  /** Phase 2 v1 master switch; env REASONING_ENABLED=false|0 is a hard veto. */
  reasoningEnabled: boolean;
  ignoreSystemFacts: boolean;
  memoryEnabled: boolean;
  memoryMinMessages: number;
  memoryUpdateEvery: number;
  memoryMaxChars: number;
  memorySampleRetain?: number;
  commandRoles: CommandRole[];
  commandPermissions: Record<string, string>;
  kb?: KnowledgeBaseSettings;
  [key: string]: unknown;   // permits customModel and future fields
}

export interface CommandRole {
  id: string;
  name: string;
  level: number;
  locked: boolean;
}

export interface Group {
  groupId: string;
  name: string;
  enabled: boolean;
  mode: 'silent' | 'mention' | 'light' | 'natural' | 'osu';
  maxPerHour: number;
  cooldownSec: number;
  /** Random-image participation is independent from the text reply mode. */
  randomImageEnabled?: boolean;
  /** Opt-in natural-language drawing, independently of random-image participation. */
  pippiDrawEnabled?: boolean;
  /** `low` keeps the old light rate; `standard` keeps the old natural rate. */
  randomImageRate?: 'low' | 'standard';
  createdAt?: string;
  updatedAt?: string;
}

export interface UserEntry {
  id?: string;
  groupId: string;
  userId: string;
  nickname: string;
  // Must stay in sync with USER_POLICIES in server/index.ts: 'owner' is a real
  // stored policy (server/bot.ts branches on it to bypass rate limits), and
  // leaving it out of this union is what let the drift go unnoticed.
  policy: 'normal' | 'whitelist' | 'priority' | 'muted' | 'blocked' | 'admin' | 'owner';
  attentionLevel: number;
  allowCommands: boolean;
  commandRoleId?: string;
  note?: string;
  customPrompt?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface MemoryEntry {
  id: string;
  userId: string;
  nickname: string;
  enabled: boolean;
  importanceLevel: number;
  importanceLabel: string;
  messageCount: number;
  profileMessageCount: number;
  pendingCount: number;
  groupsSeen: string[];
  samples: MemorySample[];
  summary: string;
  traits: string;
  speechStyle: string;
  behavior: string;
  preferences: string;
  manualNotes: string;
  profilingRule: string;
  profileMeta: Record<string, { confidence: number; evidenceCount: number; updatedAt: string }>;
  recentDynamics: { topic: string; summary: string; evidenceCount: number; firstSeenAt: string; lastSeenAt: string; groups: string[]; confidence: number }[];
  lastProfileAttemptAt?: string;
  lastProfileStatus?: 'updated' | 'checked' | 'recent-only' | 'empty' | 'error';
  lastProfileError?: string;
  lastProfiledAt?: string;
  profileFailureCount?: number;
  profileRetryAfter?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemorySample {
  content: string;
  type: 'text' | 'card' | 'media' | 'image-summary' | 'command' | 'bot-output';
  media?: { images?: { type: 'image'; url?: string; file?: string }[] };
  usedForProfile: boolean;
  riskLevel: 'normal' | 'low-confidence' | 'high-risk';
  reason: string;
  createdAt: string;
  historical?: boolean;
  context?: {
    groupId: string;
    messageId: string;
    mentionedBot: boolean;
    atTargets: string[];
    speakerName: string;
    nearby: { role: string; userId: string; nickname: string; content: string; createdAt: string }[];
  };
  contextAnalysis?: {
    subject: 'self' | 'other' | 'bot' | 'topic' | 'unclear';
    addressee: 'bot' | 'owner' | 'group' | 'user' | 'unclear';
    observationType: 'preference' | 'speechStyle' | 'behavior' | 'temporaryMood' | 'oneOffQuestion' | 'banter' | 'quote' | 'relation' | 'highRisk' | 'unclear';
    profileUse: 'normal' | 'low-confidence' | 'high-risk' | 'no';
    reason: string;
    confidence: number;
  };
}

export type StickerHistoryOutcome =
  | 'reserved'
  | 'dry_run'
  | 'rejected'
  | 'confirmed_success'
  | 'accepted_unknown'
  | 'confirmed_failure'
  | 'unknown';

export interface StickerHistory {
  id: string;
  emotion?: string;
  description?: string;
  outcome: StickerHistoryOutcome;
  reason?: string;
}

export interface MessageRecord {
  id: string;
  messageSource?: MessageSource;
  deliveryFacts?: MessageDeliveryFacts;
  provenanceRef?: string;
  mediaImageCount?: number;
  accountId?: string;
  senderId?: string;
  peerId?: string;
  originModule?: string;
  triggerMessageId?: string;
  deliveryOutcome?: string;
  confirmedAt?: string;
  receivedAtMs?: number;
  deliveryLatencyMs?: number;
  contextSummary?: string;
  requestId?: string;
  sourceMessageId?: string;
  messageId?: string; // legacy platform ID
  replyMessageId?: string;
  replyToMessageId?: string;
  replyToUserId?: string;
  replyToNickname?: string;
  role: 'user' | 'assistant';
  type: 'group' | 'private';
  groupId: string;
  userId: string;
  nickname: string;
  content: string;
  atTargets?: string[];
  media?: { images?: { type: 'image'; url?: string; file?: string }[] };
  sticker?: StickerHistory;
  inContext: boolean;
  createdAt: string;
}

export interface DecisionRecord {
  id: string;
  requestId?: string;
  messageId: string;
  groupId: string;
  userId: string;
  shouldReply: boolean;
  reason: string;
  createdAt: string;
}

export interface CommandLogEntry {
  id: string;
  messageId: string;
  type: string;
  groupId: string;
  userId: string;
  nickname: string;
  command: string;
  subCommand: string;
  rawText: string;
  isWuxinCommand: boolean;
  userRoleId: string;
  userPolicy: string;
  status: 'active' | 'ok' | 'completed' | 'denied' | 'error' | 'ignored' | 'invalid' | 'timeout';
  stage?: string;
  outcome?: string;
  reason: string;
  errorMessage?: string;
  errorName?: string;
  errorStack?: string;
  latencyMs?: number;
  startedAt?: string;
  updatedAt?: string;
  completedAt?: string;
  progress?: { stage: string; at: string; detail?: string }[];
  createdAt: string;
}

export interface ToolCallLogEntry {
  id: string;
  createdAt: string;
  groupId: string;
  userId: string;
  nickname: string;
  messageId: string;
  toolCallId: string;
  capability: string;
  args: Record<string, unknown>;
  ok: boolean;
  error: string;
  contentLength: number;
  latencyMs: number;
}

export interface SkillProfilerRunEntry {
  id: string;
  beatmapId: number;
  groupId: string;
  userId: string;
  sourceMessageId: string;
  sourceLabel: string;
  analysis: Record<string, unknown>;
  createdAt: string;
}

export interface UsageEvent {
  id: string;
  groupId: string;
  userId: string;
  model: string;
  provider?: string;
  kind?: string;           // 'memory' for memory-update calls
  totalTokens: number;
  promptTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  cacheMetricsAvailable?: boolean;
  cacheMeasuredPromptTokens?: number;
  accountingExcluded?: boolean;
  observedUsage?: unknown;
  usageKnown?: boolean;
  requestId?: string;
  purpose?: string;
  status?: string;
  fallbackFrom?: string;
  durationMs?: number;
  completionTokens: number;
  reasoningTokens: number;
  createdAt: string;
}

export interface GroupProfile {
  groupId: string;
  enabled: boolean;
  atmosphere: string;
  topics: string;
  humorStyle: string;
  pace: string;
  boundaries: string;
  botStrategy: string;
  confidence: number;
  evidenceCount: number;
  pendingMessageCount: number;
  lastAutoUpdateAt: string;
  lastUpdateStatus?: 'success' | 'running' | 'failed';
  lastUpdateError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Db {
  personaArchive?: import('./bot/personaSettings.js').ArchivedPersona[];
  socialV2: SocialState;
  ownerDirectives: OwnerDirective[];
  settings: DbSettings;
  groups: Group[];
  users: UserEntry[];
  memories: MemoryEntry[];
  groupProfiles: GroupProfile[];
  relationshipProfiles: Record<string, unknown>[];
  pendingPairCounts: Record<string, number>;
  profileAutoAttempts: Record<string, string>;
  trustScores: Record<string, unknown>;
  messages: MessageRecord[];
  decisions: DecisionRecord[];
  commandLogs: CommandLogEntry[];
  toolCallLogs: ToolCallLogEntry[];
  adminActions: Record<string, unknown>[];
  usageEvents: UsageEvent[];
  usage: {
    history?: import('./usage.js').UsageHistory;
    openai?: import('./usage.js').OpenAIUsageHistory;
    totalTokens: number;
    promptTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    cacheMeasuredPromptTokens: number;
    cacheMeasuredRequests: number;
    cacheMetricsStartedAt: string;
    requests: number;
    replies: number;
    errors: number;
  };
  [key: string]: unknown;
}

// ── LLM layer ──

export type LlmProvider = 'deepseek' | 'openai-compatible' | 'codex-app-server';

export interface LlmCompletionOptions {
  overrideModel?: string | null;
  maxTokens?: number | null;
  timeoutMs?: number;
}

export interface LlmUsage {
  total_tokens: number;
  prompt_tokens: number;
  completion_tokens: number;
}

// ── OneBot connection ──

export interface OneBotStatus {
  connected: boolean;
  lastError: string;
  lastEventAt: string;
}
