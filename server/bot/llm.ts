// @ts-nocheck -- legacy runtime module; new typed modules remain checked by tsc.
// Provider-neutral LLM client layer.
// DeepSeek is the default provider today, but the rest of the bot should call
// this module instead of depending on DeepSeek-specific names.
import { savingLlmOptions, assertSavingApiAvailable, recordSavingApiFailure } from './tokenSaving.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import OpenAI from 'openai';
import { fetchOpenAI } from '../openAITransport.js';
import { recordLlmSuccess, recordLlmError } from '../health.js';
import { completeCodexAppServerChat, codexInvocationConfig } from '../codexAppServer.js';
import { apiHostFromUrl, mergeLlmUsage, OPENAI_OFFICIAL_HOST } from '../usage.js';
import { fetchBoundedBody } from '../httpBody.js';
import { recordLlmInvocation } from '../llmLedger.js';
import {
  buildOpenAIResponsesParams,
  applyOpenAIChatReasoning,
  normalizeOpenAIResponsesResponse,
  openAIResponsesReasoningEffort,
  shouldUseOpenAIResponses,
} from './openaiResponses.js';
import { waitForLlmInvocation, markTurnFallback, hasTurnFallback, llmRequestSignal, LlmDisabledError } from '../llmPolicy.js';
import { applyModulePersonality, beginPromptCall, finishPromptCall, resolvePromptModule } from '../promptStudio.js';
import {
  currentRequestTraceId,
  extractProviderResponseTrace,
  traceEvent,
  traceModelStream,
  withRequestTrace,
} from '../requestTrace.js';
import {
  activateModelProfile,
  DEEPSEEK_BASE_URL,
  isDeepSeekVisionModel,
  resolveDeepSeekWireModel
} from '../modelConfig.js';

export interface LlmCompletionMeta {
  finishReason: string | null;
  reasoningTokens: number;
  completionTokens: number;
  totalTokens: number;
  contentEmpty: boolean;
  hadToolCalls: boolean;
  model: string;
  provider: string;
  latencyMs: number;
}

/** Pure policy helper so the empty-response retry contract is regression-testable. */
export function buildEmptyReplyRetryParams(
  params: Record<string, any>,
  options: { retainToolsOnEmpty?: boolean } = {},
): Record<string, any> {
  const retryParams = { ...params };
  if (!options.retainToolsOnEmpty && retryParams.tools) {
    delete retryParams.tools;
    delete retryParams.tool_choice;
  }
  return retryParams;
}

/**
 * Normalize completion metadata from a raw chat-completion response. Safe for
 * missing fields (non-DeepSeek providers, mocks, partial payloads): numbers
 * degrade to 0, finishReason to null, booleans to false. contentEmpty uses
 * the same rule as the existing empty-reply check (trimmed content empty).
 */
export function buildLlmCompletionMeta(raw, base) {
  const choice = raw?.choices?.[0];
  const message = choice?.message;
  const usage = raw?.usage;
  const content = String(message?.content ?? '');
  const toNonNegative = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return {
    finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
    reasoningTokens: toNonNegative(usage?.completion_tokens_details?.reasoning_tokens),
    completionTokens: toNonNegative(usage?.completion_tokens),
    totalTokens: toNonNegative(usage?.total_tokens),
    contentEmpty: content.trim().length === 0,
    hadToolCalls: Array.isArray(message?.tool_calls) && message.tool_calls.length > 0,
    model: String(raw?.model || base?.model || ''),
    provider: String(base?.provider ?? ''),
    latencyMs: Number.isFinite(Number(base?.latencyMs)) ? Number(base.latencyMs) : 0,
  };
}

/**
 * Reasoning budget exhaustion: thinking consumed the whole max_tokens budget,
 * so the model returned empty content and no tool calls. This must NOT fall
 * into the ordinary empty-reply retry (which drops tools); a thinking-aware
 * retry should raise max_tokens and keep thinking+tools.
 */
export function isReasoningBudgetExhaustion(meta) {
  return Boolean(
    meta &&
    (meta.finishReason === 'length' || meta.finishReason == null && meta.completionTokens > 0 && meta.reasoningTokens >= meta.completionTokens) &&
    meta.reasoningTokens > 0 &&
    meta.contentEmpty &&
    !meta.hadToolCalls,
  );
}

/**
 * Translate a ReasoningLevel into DeepSeek wire params. OFF disables thinking
 * and never sends reasoning_effort; LOW/HIGH/MAX enable thinking with the matching
 * effort level. `enabled=false` (kill switch) always produces the OFF shape.
 */
export function thinkingParamsForLevel(level, enabled = true) {
  if (!enabled || level === 'off') return { thinking: { type: 'disabled' } };
  if (level === 'low') return { thinking: { type: 'enabled' }, reasoning_effort: 'low' };
  if (level === 'max') return { thinking: { type: 'enabled' }, reasoning_effort: 'max' };
  return { thinking: { type: 'enabled' }, reasoning_effort: 'high' };
}

export async function collectChatCompletionStream(stream, fallbackModel = '', onProgress = undefined) {
  const message = { role: 'assistant', content: '', tool_calls: [] };
  let reasoningContent = '';
  let finishReason = null;
  let usage;
  let id = '';
  let created;
  let model = fallbackModel;
  let systemFingerprint;

  for await (const chunk of stream) {
    id = chunk?.id || id;
    created = chunk?.created ?? created;
    model = chunk?.model || model;
    systemFingerprint = chunk?.system_fingerprint ?? systemFingerprint;
    usage = chunk?.usage || usage;
    const choice = chunk?.choices?.[0];
    const delta = choice?.delta || {};
    if (typeof delta.role === 'string') message.role = delta.role;
    if (typeof delta.content === 'string') message.content += delta.content;
    const reasoningDelta = ['reasoning_content', 'reasoning', 'thinking']
      .map((key) => typeof delta?.[key] === 'string' ? delta[key] : '')
      .find(Boolean) || '';
    reasoningContent += reasoningDelta;
    for (const [position, callDelta] of (delta.tool_calls || []).entries()) {
      const index = Number.isInteger(callDelta?.index) ? callDelta.index : position;
      const call = message.tool_calls[index] || {
        id: '',
        type: 'function',
        function: { name: '', arguments: '' },
      };
      if (typeof callDelta?.id === 'string') call.id = callDelta.id;
      if (typeof callDelta?.type === 'string') call.type = callDelta.type;
      if (typeof callDelta?.function?.name === 'string') call.function.name += callDelta.function.name;
      if (typeof callDelta?.function?.arguments === 'string') call.function.arguments += callDelta.function.arguments;
      message.tool_calls[index] = call;
    }
    if (choice?.finish_reason != null) finishReason = choice.finish_reason;
    if (onProgress && (reasoningDelta || delta.content || delta.tool_calls?.length)) {
      onProgress({
        content: message.content,
        reasoning: reasoningContent,
        reasoningExposed: Boolean(reasoningContent),
        toolCallsPending: message.tool_calls.length,
      });
    }
  }

  if (reasoningContent) message.reasoning_content = reasoningContent;
  if (message.tool_calls.length === 0) message.tool_calls = null;
  return {
    id,
    object: 'chat.completion',
    ...(created != null ? { created } : {}),
    model,
    ...(systemFingerprint != null ? { system_fingerprint: systemFingerprint } : {}),
    choices: [{ index: 0, message, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

export function llmProvider(db) {
  return String(db.settings.llmProvider || 'deepseek').trim() || 'deepseek';
}

export function defaultBaseUrlForProvider(provider) {
  if (provider === 'deepseek') return DEEPSEEK_BASE_URL;
  return '';
}

export function llmProviderName(provider) {
  const names = {
    deepseek: 'DeepSeek',
    'openai-compatible': 'OpenAI-compatible',
    'codex-app-server': 'ChatGPT / Codex'
  };
  return names[provider] || provider || 'LLM';
}

function requestModelForProvider(db, provider, baseURL, options = {}) {
  void baseURL;
  const fallback = 'deepseek-chat';
  const model = String(options.model || options.overrideModel || db.settings.model || fallback).trim() || fallback;
  return provider === 'deepseek' ? resolveDeepSeekWireModel(model) : model;
}

export function mergeUsage(...items) {
  return mergeLlmUsage(...items);
}

export function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时 ${Math.round(ms / 1000)} 秒`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function toWellFormedText(value) {
  const text = String(value ?? '');
  if (typeof text.toWellFormed === 'function') return text.toWellFormed();
  let output = '';
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) {
        output += text[index] + text[index + 1];
        index += 1;
      } else {
        output += '\uFFFD';
      }
    } else if (code >= 0xDC00 && code <= 0xDFFF) {
      output += '\uFFFD';
    } else {
      output += text[index];
    }
  }
  return output;
}

export function normalizeLlmMessages(messages = []) {
  return messages.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((part) => {
          if (!part || typeof part !== 'object') return part;
          if (part.type === 'text') return { ...part, text: toWellFormedText(part.text) };
          if (part.type === 'image_url' && part.image_url) {
            return { ...part, image_url: { ...part.image_url, url: toWellFormedText(part.image_url.url) } };
          }
          return part;
        })
      : toWellFormedText(message.content),
    // DeepSeek thinking assistant messages with tool_calls must carry their
    // reasoning_content into the following tool-result round. Explicitly
    // preserve it rather than relying on the spread above.
    ...(typeof message.reasoning_content === 'string'
      ? { reasoning_content: toWellFormedText(message.reasoning_content) }
      : {})
  }));
}

const IMAGE_MIME_BY_EXT = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp'
};

function imageMimeFromRef(ref, fallback = 'image/jpeg') {
  try {
    const pathname = ref.startsWith('http') ? new URL(ref).pathname : ref;
    return IMAGE_MIME_BY_EXT[path.extname(pathname).toLowerCase()] || fallback;
  } catch {
    return fallback;
  }
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '::1') return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const match172 = host.match(/^172\.(\d+)\./);
  return Boolean(match172 && Number(match172[1]) >= 16 && Number(match172[1]) <= 31);
}

function isProbablyLocalUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'file:') return true;
    return isPrivateHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * QQ image CDN links are short-lived and often require QQ-side context.
 * OpenAI cannot reliably fetch them server-side, so auto transport downloads
 * these hosts locally and sends inline data instead.
 */
export function isQqImageHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'qq.com' || host.endsWith('.qq.com')
      || host === 'qq.com.cn' || host.endsWith('.qq.com.cn')
      || host === 'qpic.cn' || host.endsWith('.qpic.cn');
  } catch {
    return false;
  }
}

function normalizeLocalPath(ref) {
  const value = String(ref || '').trim();
  if (!value) return '';
  if (value.startsWith('file://')) return decodeURIComponent(new URL(value).pathname).replace(/^\/([A-Za-z]:\/)/, '$1');
  if (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')) return value;
  return '';
}

async function bufferToDataUrl(buffer, mime, maxBytes) {
  if (!buffer?.length) throw new Error('图片为空');
  if (buffer.length > maxBytes) {
    throw new Error(`图片过大 ${Math.round(buffer.length / 1024 / 1024)}MB，超过 ${Math.round(maxBytes / 1024 / 1024)}MB`);
  }
  return `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
}

async function fetchImageAsDataUrl(url, timeoutMs, maxBytes, signal) {
  const { response, bytes } = await fetchBoundedBody(url, { signal }, timeoutMs, maxBytes);
  if (!response.ok) throw new Error(`图片下载失败 ${response.status}`);
  const mime = response.headers.get('content-type')?.split(';')[0] || imageMimeFromRef(url);
  return bufferToDataUrl(bytes, mime, maxBytes);
}

async function localImageAsDataUrl(file, maxBytes) {
  const filePath = normalizeLocalPath(file);
  if (!filePath) throw new Error('不是可读取的本地图片路径');
  const handle = await fs.open(filePath, 'r');
  try {
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = await handle.read(bytes, size, bytes.length - size, null);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    return bufferToDataUrl(bytes.subarray(0, size), imageMimeFromRef(filePath), maxBytes);
  } finally { await handle.close(); }
}

/**
 * Codex App Server only accepts image inputs as inline data URLs. QQ image
 * segments are normally remote URLs, so the adapter must download them before
 * handing the message to Codex. Other OpenAI-compatible providers keep their
 * configured transport behavior unchanged.
 */
export async function resolveVisionImageUrl(db, image, options = {}) {
  const provider = llmProvider(db);
  const configuredTransport = String(db.settings.visionImageTransport || 'auto').toLowerCase();
  const transport = provider === 'codex-app-server' ? 'data' : configuredTransport;
  const maxBytes = Math.max(256_000, Math.min(20_000_000, Number(db.settings.visionMaxImageBytes || 6_000_000)));
  const timeoutMs = Math.max(1, Math.min(30_000, Number(db.settings.visionImageTimeoutMs || 8000), options.visionRemainingMs ?? Infinity));
  const url = String(image?.url || '').trim();
  const file = String(image?.file || '').trim();

  if (transport === 'url' && url) return url;
  if (transport === 'data') {
    if (url) {
      if (url.startsWith('data:')) return url;
      return fetchImageAsDataUrl(url, timeoutMs, maxBytes, options.signal);
    }
    if (file) return localImageAsDataUrl(file, maxBytes);
  }
  if (url) {
    if (url.startsWith('data:')) return url;
    if (isQqImageHost(url)) return fetchImageAsDataUrl(url, timeoutMs, maxBytes, options.signal);
    if (!isProbablyLocalUrl(url)) return url;
    return fetchImageAsDataUrl(url, timeoutMs, maxBytes, options.signal);
  }
  if (file) return localImageAsDataUrl(file, maxBytes);
  throw new Error('图片缺少 url/file');
}

export async function attachVisionImages(db, messages, images = [], options = {}) {
  options.onVisionAttached?.([]);
  if (!images?.length) return messages;
  const provider = llmProvider(db);
  const requestedModel = options.model || options.overrideModel || db.settings.model;
  if (provider === 'deepseek' && !isDeepSeekVisionModel(requestedModel)) return messages;
  const maxImages = Math.max(1, Math.min(6, Number(db.settings.visionMaxImages || 3)));
  const usable = [];
  const attached = [];
  const errors = [];
  const deadline = Date.now() + Math.max(1, Math.min(30_000, Number(db.settings.visionImageTimeoutMs || 8000), options.timeoutMs ?? Infinity));
  for (const image of images.slice(0, maxImages)) {
    options.signal?.throwIfAborted();
    try {
      options.beforeDispatch?.();
      const visionRemainingMs = deadline - Date.now();
      if (visionRemainingMs <= 0) { errors.push('图片准备阶段超时'); break; }
      const url = await withTimeout(resolveVisionImageUrl(db, image, { ...options, visionRemainingMs }), visionRemainingMs, '图片准备');
      if (image.avatarId && image.avatarLabel) {
        usable.push({ type: 'text', text: 'QQ 头像 ' + image.avatarId + '（' + image.avatarLabel + '），仅本轮可用。' });
      }
      attached.push(image);
      usable.push({ type: 'image_url', image_url: { url } });
    } catch (error) {
      options.signal?.throwIfAborted();
      errors.push(String(error?.message || error));
    }
  }
  if (!usable.length) {
    if (!errors.length) return messages;
  }
  const next = [...messages];
  const lastIndex = next.map((message) => message.role).lastIndexOf('user');
  if (lastIndex < 0) return messages;
  const last = next[lastIndex];
  const text = Array.isArray(last.content)
    ? last.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
    : String(last.content || '');
  const note = usable.length
    ? `\n\n【视觉输入】本轮已附带 ${attached.length} 张图片。请只基于实际附带图片回答；如果图片不可读，明确说明。`
    : `\n\n【视觉输入】收到图片占位符，但图片传输失败：${errors.slice(0, 2).join('；')}。不能编造图片内容。`;
  next[lastIndex] = {
    ...last,
    content: [{ type: 'text', text: text + note }, ...usable]
  };
  options.onVisionAttached?.(attached);
  return next;
}

export function createLLMClient(db, requestedModel = db.settings.model) {
  const resolvedSettings = activateModelProfile(db.settings, requestedModel);
  const resolvedDb = { ...db, settings: resolvedSettings };
  const provider = llmProvider(resolvedDb);
  const apiKey = resolvedSettings.apiKey;
  if (!apiKey) {
    throw new Error(`${llmProviderName(provider)} API Key 还没有填写，请先在 GUI 的“模型设置”里填写。`);
  }
  const baseURL = resolvedSettings.apiBaseUrl || defaultBaseUrlForProvider(provider);
  return {
    provider,
    baseURL,
    settings: resolvedSettings,
    client: new OpenAI({
      apiKey,
      baseURL: baseURL || undefined,
      fetch: provider === 'openai-compatible' ? fetchOpenAI : undefined
    })
  };
}

/** OpenAI official endpoints use max_completion_tokens for newer chat models. */
export function isOfficialOpenAIEndpoint(baseURL: unknown): boolean {
  try {
    return new URL(String(baseURL || '')).hostname.toLowerCase() === 'api.openai.com';
  } catch {
    return false;
  }
}

/** Pick the provider-specific completion limit field without changing relays. */
export function completionLimitField(provider: string, baseURL: unknown): 'max_completion_tokens' | 'max_tokens' {
  return provider === 'openai-compatible' && isOfficialOpenAIEndpoint(baseURL)
    ? 'max_completion_tokens'
    : 'max_tokens';
}

/** Official OpenAI reasoning models reject custom temperature values. */
export function shouldSetTemperature(provider: string, baseURL: unknown): boolean {
  return !(provider === 'openai-compatible' && isOfficialOpenAIEndpoint(baseURL));
}

// Keep usage accounting without copying private observations into the
// originating chat trace or the prompt history.
export async function completePrivateChat(db, options) {
  return withRequestTrace('', () => completeChat(db, {
    ...options, privateMemory: true, requestMaxRetries: 0, retryOnEmpty: false,
  }));
}

export { completePrivateChat as completePrivateProfileChat };

export async function completeChat(db, options = {}) {
  const signal = llmRequestSignal(db, options.signal);
  signal.throwIfAborted();
  assertSavingApiAvailable(db);
  options = savingLlmOptions(db, { ...options, signal });
  if (!options.promptStudioApplied) {
    const promptModule = resolvePromptModule(options);
    options = {
      ...options,
      messages: applyModulePersonality(
        options.messages || [],
        promptModule.id,
        db?.settings?.personaModulePrompts || {},
      ),
      promptStudioModuleId: promptModule.id,
      promptStudioApplied: true,
    };
  }
  const promptModule = resolvePromptModule({ ...options, promptModule: options.promptStudioModuleId });
  // Replacing a pending preference cancels its review. Keep usage accounting,
  // but don't mark the provider unhealthy for a deliberate cancellation.
  const cancelledReview = () => promptModule.id === 'moderation' && signal.aborted && !(signal.reason instanceof LlmDisabledError);
  const privateError = () => cancelledReview() ? '已取消旧审核'
    : promptModule.id === 'moderation' ? '称呼或风格审核调用失败' : '后台记忆模型调用失败';
  const drawEnabled = (options.tools || []).some(tool => tool?.function?.name === 'Draw');
  if (Number(options.completionBudget) > 0 && llmProvider(db) === 'codex-app-server') {
    throw new Error('当前 Codex 通道不支持本活动要求的单次输出上限，请使用已配置的 API 模型进行自主阅读');
  }
  if (llmProvider(db) === 'codex-app-server') {
    const fallbackKey = `${db.settings.codexExecutable || ''}:${db.settings.codexModel || ''}`;
    const runFallback = async (message) => {
      const fallbackProvider = ['deepseek', 'openai-compatible'].includes(String(db.settings.codexFallbackProvider))
        ? String(db.settings.codexFallbackProvider) : 'deepseek';
      const fallbackModel = String(db.settings.codexFallbackModel || db.settings.model || 'deepseek-v4-flash').trim();
      const fallbackSettings = activateModelProfile({ ...db.settings, llmProvider: fallbackProvider }, fallbackModel);
      const fallback = await completeChat({ ...db, settings: fallbackSettings }, {
        ...options, model: fallbackModel, overrideModel: fallbackModel, codexFallbackAttempt: true, fallbackFrom: 'codex-app-server',
      });
      markTurnFallback(fallbackKey);
      return { ...fallback, fallbackFrom: 'codex-app-server', fallbackReason: message.slice(0, 300) };
    };
    if (!options.privateMemory && db.settings.codexFallbackEnabled !== false && !options.codexFallbackAttempt && hasTurnFallback(fallbackKey)) {
      traceEvent('MODEL', 'provider_fallback_reused', { provider: 'codex-app-server', reason: 'earlier failure in same turn' });
      return runFallback('本轮沿用已成功的备用供应商');
    }
    const reservation = await waitForLlmInvocation(Number(options.timeoutMs || db.settings.codexTimeoutMs || 90_000), signal);
    const invocationId = crypto.randomUUID();
    const started = Date.now();
    const invocationConfig = codexInvocationConfig(db.settings, options);
    const model = invocationConfig.model;
    traceEvent('MODEL', 'model_call_started', {
      status: 'running',
      invocationId,
      attempt: 1,
      role: options.traceRole || 'assistant',
      purpose: options.tracePurpose || options.label || 'Codex App Server 调用',
      provider: 'codex-app-server',
      model,
      messageCount: options.messages?.length || 0,
      toolCount: options.tools?.length || 0,
      streaming: false,
      thinkingEnabled: true,
      effort: invocationConfig.effort,
      capabilities: invocationConfig.capabilities,
      unsupportedOptions: invocationConfig.unsupportedOptions,
    });
    try {
      signal.throwIfAborted();
      const codexMessages = normalizeLlmMessages(
        await attachVisionImages(db, options.messages || [], options.visionImages || [], { ...options, timeoutMs: reservation.remainingMs() })
      );
      signal.throwIfAborted();
      if (reservation.remainingMs() <= 0) throw new Error('LLM_TURN_BUDGET_EXHAUSTED: 图片准备耗尽调用时限');
      options.beforeDispatch?.();
      const promptCallId = options.privateMemory ? '' : beginPromptCall({
        id: invocationId,
        options,
        module: promptModule,
        provider: 'codex-app-server',
        model,
        messages: codexMessages,
        tools: options.tools || [],
      });
      if (promptCallId) traceEvent('PROMPT', 'prompt_snapshot_created', { promptCallId, moduleId: promptModule.id, messageCount: codexMessages.length, toolCount: options.tools?.length || 0 });
      const result = await completeCodexAppServerChat(db, { ...options, messages: codexMessages, timeoutMs: reservation.remainingMs() });
      signal.throwIfAborted();
      finishPromptCall(promptCallId, {
        status: 'ok', provider: result.provider, model: result.model,
        response: extractProviderResponseTrace(result.raw, drawEnabled), durationMs: Date.now() - started,
      });
      result.usage = recordLlmInvocation({ invocationId, provider: result.provider, model: result.model,
        purpose: options.tracePurpose || options.label || 'assistant', startedAt: started, usage: result.usage });
      const latencyMs = Date.now() - started;
      recordLlmSuccess(latencyMs);
      traceEvent('MODEL', 'model_call_completed', {
        status: 'ok',
        durationMs: latencyMs,
        invocationId,
        attempt: 1,
        role: options.traceRole || 'assistant',
        purpose: options.tracePurpose || options.label || 'Codex App Server 调用',
        provider: 'codex-app-server',
        model: result.model,
        streaming: false,
        response: extractProviderResponseTrace(result.raw, drawEnabled),
      });
      return {
        ...result,
        meta: buildLlmCompletionMeta(result.raw, {
          model: result.model,
          provider: result.provider,
          latencyMs,
        }),
      };
    } catch (error) {
      const usage = error?.usage;
      if (signal.reason instanceof LlmDisabledError) error = signal.reason;
      const message = options.privateMemory ? privateError() : String(error?.message || error?.code || error);
      if (!options.privateMemory) finishPromptCall(invocationId, { status: 'error', error: message, provider: 'codex-app-server', model, durationMs: Date.now() - started });
      recordLlmInvocation({ invocationId, provider: 'codex-app-server', model,
        purpose: options.tracePurpose || options.label || 'assistant', startedAt: started, error: message, usage });
      if (!(error instanceof LlmDisabledError) && !cancelledReview()) recordLlmError(message);
      traceEvent('MODEL', 'model_call_failed', {
        status: 'error',
        durationMs: Date.now() - started,
        invocationId,
        attempt: 1,
        role: options.traceRole || 'assistant',
        purpose: options.tracePurpose || options.label || 'Codex App Server 调用',
        provider: 'codex-app-server',
        model,
        error: message,
      });
      if (signal.aborted) throw signal.reason;
      if (options.privateMemory || db.settings.codexFallbackEnabled === false || options.codexFallbackAttempt) throw error;
      if (message.includes('LLM_TURN_BUDGET_EXHAUSTED')) throw error;
      reservation.release();
      try {
        return await runFallback(message);
      } catch (fallbackError) {
        signal.throwIfAborted();
        throw new Error(`Codex 调用失败：${message}；旧供应商自动降级也失败：${String(fallbackError?.message || fallbackError)}`);
      }
    } finally {
      reservation.release();
    }
  }

  const requestedModel = options.model || options.overrideModel || db.settings.model;
  const { provider, client, baseURL, settings } = createLLMClient(db, requestedModel);
  const apiHost = apiHostFromUrl(baseURL)
    || (provider === 'openai-compatible' ? OPENAI_OFFICIAL_HOST : '');
  const resolvedDb = { ...db, settings };
  const started = Date.now();
  const messages = normalizeLlmMessages(
    await attachVisionImages(resolvedDb, options.messages || [], options.visionImages || [], options)
  );
  // Responses-only bookkeeping must never leak into Chat Completions requests.
  const chatMessages = messages.map(({ responses_output, ...message }) => message);
  let params = {
    model: requestModelForProvider(resolvedDb, provider, baseURL, { ...options, model: requestedModel }),
    messages: chatMessages,
  };
  if (shouldSetTemperature(provider, baseURL)) {
    params.temperature = Number(options.temperature ?? settings.temperature ?? 0.85);
  }

  // Thinking is selected by each call site. Calls without a reasoning policy
  // stay explicitly disabled rather than inheriting the provider's default.
  const thinkingEnabled = provider === 'deepseek'
    && ['enabled', 'high', 'max'].includes(String(options.thinking?.type || ''));
  if (provider === 'deepseek') {
    params.thinking = options.thinking || { type: 'disabled' };
    if (options.reasoning_effort) {
      params.reasoning_effort = options.reasoning_effort;
    }
  }
  params = applyOpenAIChatReasoning(params, provider, baseURL, options.reasoning_effort, options.thinking);
  // Thinking requests must not be capped by the chat-default token limit; the
  // reasoning content itself needs budget, so keep the provider's own limit.
  // OpenAI official endpoints use max_completion_tokens; DeepSeek and
  // third-party OpenAI-compatible relays keep max_tokens.
  const completionLimit = Number(options.completionBudget) > 0
    ? Math.max(128, Math.min(8192, Math.floor(Number(options.completionBudget))))
    : (!thinkingEnabled ? Number(options.maxTokens || settings.maxTokens || 420) : null);
  if (completionLimit !== null) {
    params[completionLimitField(provider, baseURL)] = completionLimit;
  }

  // Tool calling support (OpenAI function-calling format)
  if (options.tools?.length) {
    params.tools = options.tools;
    params.tool_choice = options.tool_choice || 'auto';
  }

  if (options.responseFormat) {
    params.response_format = options.responseFormat;
  }

  let providerAttempt = 0;
  const runCompletion = async (nextParams) => {
    const reservation = await waitForLlmInvocation(Number(options.timeoutMs || 45_000) + 1000, signal);
    providerAttempt += 1;
    const invocationId = crypto.randomUUID();
    const invocationStarted = Date.now();
    const requestTimeoutMs = Math.max(1, Math.min(Number(options.timeoutMs || 45_000), reservation.remainingMs() - 1000));
    const requestMaxRetries = Math.max(0, Number(options.requestMaxRetries ?? 2));
    const outerTimeoutMs = Math.max(1, Math.min(requestTimeoutMs + 1000, reservation.remainingMs()));
    const label = options.label || `${llmProviderName(provider)} 调用`;
    const promptCallId = options.privateMemory ? '' : beginPromptCall({
      id: invocationId,
      options,
      module: promptModule,
      provider,
      model: nextParams.model,
      messages: nextParams.messages,
      tools: nextParams.tools || [],
    });
    if (promptCallId) traceEvent('PROMPT', 'prompt_snapshot_created', { promptCallId, moduleId: promptModule.id, messageCount: nextParams.messages?.length || 0, toolCount: nextParams.tools?.length || 0 });
    const streaming = provider === 'deepseek'
      && Boolean(currentRequestTraceId())
      && options.traceStreaming !== false;
    const useResponses = shouldUseOpenAIResponses(
      provider,
      baseURL,
      nextParams.model,
      Boolean(nextParams.tools?.length),
    );
    const responsesEffort = useResponses
      ? openAIResponsesReasoningEffort(nextParams.model, options.reasoning_effort)
      : null;
    // These are the wire request, not a claim about the provider's execution.
    const requestedReasoning = provider === 'deepseek' ? {
      thinkingEnabled: nextParams.thinking?.type === 'enabled',
      requestedReasoningEffort: nextParams.reasoning_effort || null,
    } : responsesEffort ? {
      requestedReasoningEffort: responsesEffort,
    } : {};
    traceEvent('MODEL', 'model_call_started', {
      status: 'running',
      invocationId,
      attempt: providerAttempt,
      role: options.traceRole || 'assistant',
      purpose: options.tracePurpose || label,
      provider,
      model: nextParams.model,
      messageCount: nextParams.messages?.length || 0,
      toolCount: nextParams.tools?.length || 0,
      streaming,
      transport: useResponses ? 'responses' : 'chat.completions',
      ...requestedReasoning,
    });
    // The outer timeout must do more than stop waiting: abort the SDK's
    // in-flight fetch AND cancel its pending retries. SDK v6 propagates
    // `signal` to the per-attempt fetch and re-checks it before every attempt,
    // so an abort during backoff prevents the next HTTP request entirely.
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal.reason);
    if (signal.aborted) abortFromCaller();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), outerTimeoutMs);
    try {
      signal.throwIfAborted();
      options.beforeDispatch?.();
      let response: any;
      if (useResponses) {
        const responsesParams = buildOpenAIResponsesParams(nextParams, messages, options);
        const rawResponse = await withTimeout(
          client.responses.create(responsesParams, {
            timeout: requestTimeoutMs,
            maxRetries: requestMaxRetries,
            signal: controller.signal,
          }),
          outerTimeoutMs,
          label
        );
        response = normalizeOpenAIResponsesResponse(rawResponse, nextParams.model);
      } else if (streaming) {
        let lastPublishedAt = 0;
        let latestProgress;
        let lastPublishedSignature = '';
        const publishProgress = (force = false) => {
          if (!latestProgress) return;
          const now = Date.now();
          const signature = `${latestProgress.reasoning.length}:${latestProgress.content.length}:${latestProgress.toolCallsPending}`;
          if (!force && lastPublishedAt > 0 && now - lastPublishedAt < 120) return;
          if (signature === lastPublishedSignature) return;
          lastPublishedAt = now;
          lastPublishedSignature = signature;
          traceModelStream(invocationId, {
            status: 'running',
            durationMs: now - invocationStarted,
            purpose: options.tracePurpose || label,
            attempt: providerAttempt,
            provider,
            model: nextParams.model,
            response: drawEnabled ? { reasoningExposed: latestProgress.reasoningExposed, toolCallsPending: latestProgress.toolCallsPending } : latestProgress,
            streaming: true,
          });
        };
        const stream = await withTimeout(
          client.chat.completions.create({
            ...nextParams,
            stream: true,
            stream_options: { include_usage: true },
          }, {
            timeout: requestTimeoutMs,
            maxRetries: requestMaxRetries,
            signal: controller.signal,
          }),
          outerTimeoutMs,
          label
        );
        const remainingMs = Math.max(1, outerTimeoutMs - (Date.now() - invocationStarted));
        response = await withTimeout(
          collectChatCompletionStream(stream, nextParams.model, (progress) => {
            latestProgress = progress;
            publishProgress(false);
          }),
          remainingMs,
          label
        );
        publishProgress(true);
        traceModelStream(invocationId, {
          status: 'ok',
          durationMs: Date.now() - invocationStarted,
          purpose: options.tracePurpose || label,
          attempt: providerAttempt,
          provider,
          model: nextParams.model,
          response: (drawEnabled && latestProgress
            ? { reasoningExposed: latestProgress.reasoningExposed, toolCallsPending: latestProgress.toolCallsPending }
            : latestProgress) || {
            content: '', reasoning: '', reasoningExposed: false, toolCallsPending: 0,
          },
          streaming: true,
        });
      } else {
        response = await withTimeout(
          client.chat.completions.create(nextParams, {
            timeout: requestTimeoutMs,
            maxRetries: requestMaxRetries,
            signal: controller.signal,
          }),
          outerTimeoutMs,
          label
        );
      }
      const responseTrace = extractProviderResponseTrace(response, drawEnabled);
      traceEvent('MODEL', 'model_call_completed', {
        status: 'ok',
        durationMs: Date.now() - invocationStarted,
        invocationId,
        attempt: providerAttempt,
        role: options.traceRole || 'assistant',
        purpose: options.tracePurpose || label,
        provider,
        model: nextParams.model,
        returnedModel: response.model || null,
        streaming,
        transport: useResponses ? 'responses' : 'chat.completions',
        ...requestedReasoning,
        reasoningObserved: Boolean(responseTrace.reasoningExposed || responseTrace.usage?.reasoningTokens > 0),
        response: responseTrace,
      });
      finishPromptCall(promptCallId, {
        status: 'ok', provider, model: response.model || nextParams.model,
        response: responseTrace, durationMs: Date.now() - invocationStarted,
      });
      return {
        text: response.choices?.[0]?.message?.content?.trim() || '',
        usage: recordLlmInvocation({ invocationId, provider, model: response.model || nextParams.model,
          purpose: options.tracePurpose || label, startedAt: invocationStarted, apiHost, usage: response.usage,
          fallbackFrom: options.fallbackFrom }),
        raw: response
      };
    } catch (error) {
      if (signal.reason instanceof LlmDisabledError) error = signal.reason;
      if (!cancelledReview()) recordSavingApiFailure(db, error);
      finishPromptCall(promptCallId, { status: 'error', error: error?.message || String(error), provider, model: nextParams.model, durationMs: Date.now() - invocationStarted });
      traceEvent('MODEL', 'model_call_failed', {
        status: 'error',
        durationMs: Date.now() - invocationStarted,
        invocationId,
        attempt: providerAttempt,
        role: options.traceRole || 'assistant',
        purpose: options.tracePurpose || label,
        provider,
        model: nextParams.model,
        error: error?.message || String(error),
      });
      recordLlmInvocation({ invocationId, provider, model: nextParams.model,
        purpose: options.tracePurpose || label, startedAt: invocationStarted, apiHost, error: options.privateMemory ? privateError() : error,
        fallbackFrom: options.fallbackFrom });
      // The abort fires at the same instant the outer timer rejects, so the
      // SDK usually settles first with APIUserAbortError. Normalize it back to
      // the same user-facing timeout message callers saw before.
      if (error instanceof OpenAI.APIUserAbortError) {
        throw new Error(`${label} 超时 ${Math.round(outerTimeoutMs / 1000)} 秒`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abortFromCaller);
      reservation.release();
    }
  };

  const retryAfterEmpty = async (first) => {
    // Autonomous work pays for every attempt and must never remove its cap.
    if (Number(options.completionBudget) > 0) return first;
    if (options.retryOnEmpty === false) return first;
    const firstMeta = buildLlmCompletionMeta(first.raw, {
      model: params.model,
      provider,
      latencyMs: 0,
    });
    if (isReasoningBudgetExhaustion(firstMeta)) {
      // Thinking consumed the whole output budget. Retry once with tools
      // intact and no max_tokens cap; never route through the tools-dropping
      // empty-reply retry below.
      const retryParams = { ...params };
      delete retryParams.max_tokens;
      delete retryParams.max_completion_tokens;
      const second = await runCompletion(retryParams);
      return {
        text: second.text,
        usage: mergeUsage(first.usage, second.usage),
        raw: second.raw
      };
    }
    if (first.text || (first.raw?.choices?.[0]?.message?.tool_calls?.length > 0)) return first;
    const retryParams = buildEmptyReplyRetryParams(params, {
      retainToolsOnEmpty: options.retainToolsOnEmpty === true,
    });
    const second = await runCompletion(retryParams);
    return {
      text: second.text,
      usage: mergeUsage(first.usage, second.usage),
      raw: second.raw
    };
  };

  try {
    const result = await retryAfterEmpty(await runCompletion(params));
    signal.throwIfAborted();
    recordLlmSuccess(Date.now() - started);
    return {
      ...result,
      provider,
      model: params.model,
      latencyMs: Date.now() - started,
      meta: buildLlmCompletionMeta(result.raw, {
        model: params.model,
        provider,
        latencyMs: Date.now() - started,
      })
    };
  } catch (error) {
    if (error instanceof LlmDisabledError) throw error;
    if (cancelledReview()) throw signal.reason;
    recordLlmError(options.privateMemory ? privateError() : String(error?.message || error?.code || ''));
    const message = String(error?.message || error?.code || '');
    if (/Connection error/i.test(message) || error?.name === 'APIConnectionError') {
      const cause = error?.cause?.code || error?.cause?.message || '';
      throw new Error(`${llmProviderName(provider)} 连接失败：${baseURL || '未配置 API 地址'}。${cause || message}`);
    }
    throw error;
  }
}

export async function callLLM(db, messages, options = {}) {
  return completeChat(db, {
    ...options,
    messages,
    model: options.overrideModel || db.settings.model || 'deepseek-chat'
  });
}

export const callDeepSeek = callLLM;
