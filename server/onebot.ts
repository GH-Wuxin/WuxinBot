// @ts-nocheck -- legacy runtime module; new typed modules remain checked by tsc.
import WebSocket from 'ws';
import { fetchBoundedBody } from './httpBody.js';
import { readDb } from './store.js';
import { oneBotToInternal, processIncomingAdmitted } from './bot.js';
import { extractImageInputs, normalizeMessage } from './bot/cleaning.js';
import {
  setOneBotConnected,
  setOneBotEvent,
  setOneBotError,
  setOneBotDetail,
  recordSendSuccess,
  recordSendError,
  recordSendAcceptedUnknown,
  recordSendUnknown,
  recordGroupActivity,
  getConnectionAggregates,
  resetRecentGroupSample,
} from './health.js';
import { createConnectionStatus } from './onebotStatus.js';
import { tryResolveBotResponse } from './bots/executor.js';
import { runInboundTask } from './bot/inboundGate.js';
import { tryBeginOutboundMessage, finishOutboundMessage, observeSelfMessage, conversationKey, messageAccount, unavailableQuote } from './messageFacts.js';
import { deliveryFacts, resolveMessageSource } from './messageProvenance.js';

let ws;
let reconnectTimer = null;
let reconnectEnabled = false;
let reconnectAttempt = 0;
let reconnectStableTimer = null;
let statusProbeTimer = null;
let statusSampleTimer = null;

const RECONNECT_BASE_DELAY_MS = 1_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
// Backoff only resets after the connection proved itself stable. Resetting on
// every 'open' would let a server that accepts and immediately closes (e.g. an
// auth rejection) drive a fixed 1s accept-close storm forever.
const RECONNECT_STABLE_AFTER_MS = 30_000;

// Quoted-message hydration sits on the inbound critical path: every reply or
// quote holds one of the six inbound admission slots while NapCat answers
// /get_msg. NapCat never answers for messages it has dropped from its cache, so
// the 12s default deadline turned each of those into a 12s stall (446 logged
// timeouts, plus the burst that exhausted the 48-slot waiting queue). Keep the
// deadline short, remember failures so a repeatedly quoted message does not pay
// it twice, and skip the round trip when the local store already resolved it.
const QUOTED_MESSAGE_TIMEOUT_MS = 2_500;
const QUOTED_MESSAGE_FAILURE_TTL_MS = 5 * 60_000;
const QUOTED_MESSAGE_FAILURE_CACHE_MAX = 500;
const quotedMessageFailures = new Map<string, number>();

function quotedMessageFailureCached(messageId: string): boolean {
  const expiresAt = quotedMessageFailures.get(messageId);
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    quotedMessageFailures.delete(messageId);
    return false;
  }
  return true;
}

function rememberQuotedMessageFailure(messageId: string): void {
  if (quotedMessageFailures.size >= QUOTED_MESSAGE_FAILURE_CACHE_MAX) {
    const oldest = quotedMessageFailures.keys().next();
    if (!oldest.done) quotedMessageFailures.delete(oldest.value);
  }
  quotedMessageFailures.set(messageId, Date.now() + QUOTED_MESSAGE_FAILURE_TTL_MS);
}

// P0-A: four-dimensional connection observer (transport / NapCat API /
// QQ session / heartbeat). It never reconnects or restarts anything; it only
// records evidence so "WS alive but QQ dead" is observable.
const connectionStatus = createConnectionStatus({
  getAggregates: getConnectionAggregates,
});

// OneBot adapter responsibilities:
// - Connect to NapCat's WebSocket server to receive QQ events.
// - Send normal QQ messages or merged-forward cards through NapCat HTTP.
// The AI/chat logic deliberately lives in bot.ts, not here.
export function getOneBotStatus() {
  return connectionStatus.snapshot();
}

function scheduleReconnect() {
  if (!reconnectEnabled || reconnectTimer) return;
  const attempt = reconnectAttempt;
  reconnectAttempt += 1;
  // Exponential backoff with jitter prevents a fixed 5s loop from turning a
  // NapCat outage into an endless reconnect storm, while keeping the first
  // retry fast for a routine close. Jitter only applies while ramping up:
  // once the backoff reaches the 30s cap the delay is exactly the cap.
  const backoff = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_DELAY_MS * 2 ** attempt);
  const delay = Math.min(RECONNECT_MAX_DELAY_MS, backoff + Math.floor(Math.random() * 500));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectionStatus.markReconnect();
    syncHealth();
    connectOneBot();
  }, delay);
}

function closeSocketQuietly(socket) {
  if (!socket) return;
  // A WebSocket closed while CONNECTING still emits an 'error' event. Without
  // a listener that EventEmitter error is an uncaught exception that kills the
  // process, so install a no-op error handler after detaching real handlers.
  socket.removeAllListeners();
  socket.on('error', () => {});
  try {
    socket.close();
  } catch {
    // Ignore close errors during replacement/shutdown.
  }
}

function oneBotHeaders(db) {
  const headers = { 'Content-Type': 'application/json' };
  if (db?.settings?.oneBotAccessToken) {
    headers.Authorization = `Bearer ${db.settings.oneBotAccessToken}`;
  }
  return headers;
}

function clearReconnectStableTimer() {
  if (reconnectStableTimer) {
    clearTimeout(reconnectStableTimer);
    reconnectStableTimer = null;
  }
}

function armReconnectStableTimer() {
  clearReconnectStableTimer();
  reconnectStableTimer = setTimeout(() => {
    reconnectStableTimer = null;
    reconnectAttempt = 0;
  }, RECONNECT_STABLE_AFTER_MS);
  reconnectStableTimer.unref?.();
}

async function fetchWithTimeout(url, options, timeoutMs = 12_000) {
  const { response, bytes } = await fetchBoundedBody(url, options, timeoutMs);
  return { ok: response.ok, status: response.status, text: async () => bytes.toString('utf8') };
}

export class OneBotDeliveryError extends Error {
  constructor(message, deliveryOutcome, detail = '') {
    super(message);
    this.name = 'OneBotDeliveryError';
    this.deliveryOutcome = deliveryOutcome;
    this.detail = detail;
  }
}

function echoResult(kind, outcome, detail = '') {
  return detail ? { kind, outcome, detail } : { kind, outcome };
}

function echoDetail(payload, fallback) {
  const code = Object.prototype.hasOwnProperty.call(payload || {}, 'retcode')
    ? String(payload.retcode)
    : '';
  const message = String(payload?.message || payload?.wording || payload?.msg || '').slice(0, 500);
  return `${fallback}${code ? ` retcode ${code}` : ''}${message ? ` ${message}` : ''}`.trim();
}

// OneBot 11 echoes must be a JSON object with a strict status/retcode pair,
// except for the deliberately retained numeric-retcode-only compatibility
// branch. HTTP 200 or an empty body says nothing about delivery; 'async'
// means accepted but not confirmed. Keep protocol/transport uncertainty
// separate from a confirmed action failure so callers do not blindly resend.
export function parseOneBotEcho(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return echoResult('failed', 'unknown', 'OneBot 返回了无法解析的回执（空 body、HTML 或非 JSON 对象）');
  }
  const hasStatus = Object.prototype.hasOwnProperty.call(payload, 'status');
  const status = typeof payload.status === 'string' ? payload.status.toLowerCase() : null;
  const hasRetcode = Object.prototype.hasOwnProperty.call(payload, 'retcode');
  const retcode = payload.retcode;
  const validRetcode = typeof retcode === 'number' && Number.isInteger(retcode) && Number.isFinite(retcode);
  if (hasRetcode && !validRetcode) {
    return echoResult('failed', 'unknown', echoDetail(payload, 'OneBot retcode 类型无效'));
  }
  if (hasStatus) {
    if (!status || !hasRetcode) {
      return echoResult('failed', 'unknown', 'OneBot 回执必须同时包含有效 status 与 retcode');
    }
    if (status === 'ok' && retcode === 0) return echoResult('ok', 'confirmed_success');
    if (status === 'async' && retcode === 1) return echoResult('async', 'accepted_unknown');
    if (status === 'failed' && retcode !== 0) {
      return echoResult('failed', 'confirmed_failure', echoDetail(payload, 'OneBot action failed'));
    }
    return echoResult('failed', 'unknown', echoDetail(payload, 'OneBot status/retcode 矛盾'));
  }
  if (hasRetcode && retcode === 0) return echoResult('ok', 'confirmed_success');
  if (hasRetcode && retcode === 1) return echoResult('async', 'accepted_unknown');
  if (hasRetcode) {
    return echoResult('failed', 'confirmed_failure', echoDetail(payload, 'OneBot action failed'));
  }
  return echoResult('failed', 'unknown', 'OneBot 回执缺少 status/retcode，无法确认结果');
}

/**
 * 调一个 OneBot 动作接口。
 *
 * 用途是补消息里没有的信息（比如 @ 的人叫什么）。这类调用是**可选增强**：
 * 拿不到就返回 null，让调用方退回原来的表现，而不是把整轮回复拖垮。
 * 发送消息不走这里 —— 那条路径有回执语义，不能和只读查询混在一起。
 */
export async function callOneBotAction(db, action, params = {}, timeoutMs = 8_000) {
  const baseUrl = String(db?.settings?.oneBotHttpUrl || '').trim();
  if (!baseUrl) return null;
  try {
    const response = await fetchWithTimeout(`${baseUrl.replace(/\/$/, '')}/${action}`, {
      method: 'POST',
      headers: oneBotHeaders(db),
      body: JSON.stringify(params || {}),
    }, timeoutMs);
    const payload = await assertOneBotSuccess(response, `OneBot 动作 ${action}`);
    return payload?.data ?? payload ?? null;
  } catch (error) {
    console.warn(`[onebot] 动作 ${action} 调用失败，按拿不到处理:`, String(error?.message || error).slice(0, 200));
    return null;
  }
}

async function assertOneBotSuccess(response, label) {
  const body = await response.text();
  if (!response.ok) {
    throw new OneBotDeliveryError(
      `${label}：HTTP ${response.status} ${String(body).slice(0, 500)}`,
      'unknown',
    );
  }

  let payload = null;
  if (body.trim()) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new OneBotDeliveryError(`${label}：OneBot 返回了无效 JSON`, 'unknown');
    }
  }

  const echo = parseOneBotEcho(payload);
  if (echo.outcome === 'confirmed_failure' || echo.outcome === 'unknown') {
    throw new OneBotDeliveryError(`${label}：${echo.detail}`, echo.outcome, echo.detail);
  }
  // 'ok' is a confirmed success; 'async' returns the payload as an accepted-
  // unknown submission and is deliberately not an error here.
  return payload;
}

function deliveryResult(payload) {
  const echo = parseOneBotEcho(payload);
  return {
    kind: echo.kind,
    outcome: echo.outcome,
    messageId: payload?.data?.message_id,
  };
}

function dedupeImages(images) {
  const seen = new Set();
  return images.filter((image) => {
    const key = String(image?.url || image?.file || '');
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function hydrateQuotedMessage(event) {
  const replyMessageId = String(event?.replyMessageId || '').trim();
  if (!replyMessageId) return event;

  // oneBotToInternal already resolved this quote from the local store, text and
  // images included. Asking NapCat again only re-fetches what we already have.
  if (event?.quotedMessage) return event;

  // A message NapCat cannot serve now will not become servable seconds later.
  const db = readDb();
  const cacheKey = `${messageAccount(db, event)}:${conversationKey(event)}:${replyMessageId}`;
  if (quotedMessageFailureCached(cacheKey)) return event;
  const baseUrl = String(db.settings.oneBotHttpUrl || '').replace(/\/$/, '');
  if (!baseUrl) return event;

  try {
    const messageId = /^\d+$/.test(replyMessageId) ? Number(replyMessageId) : replyMessageId;
    const response = await fetchWithTimeout(`${baseUrl}/get_msg`, {
      method: 'POST',
      headers: oneBotHeaders(db),
      body: JSON.stringify({ message_id: messageId }),
    }, QUOTED_MESSAGE_TIMEOUT_MS);
    const payload = await assertOneBotSuccess(response, '读取 QQ 引用消息失败');
    const data = payload?.data || {};
    // A platform lookup by ID alone is not permission to disclose another room.
    const senderId = String(data.sender?.user_id || data.user_id || '');
    const account = messageAccount(db, event);
    const sameScope = event.type === 'group'
      ? String(data.group_id || '') === String(event.groupId)
      : !data.group_id && data.message_type === 'private'
        && (senderId === String(event.userId) || senderId === account
          && String(data.target_id || data.peer_id || '') === String(event.userId));
    if (!sameScope || unavailableQuote(readDb(),event,senderId) || data.message_id != null && String(data.message_id) !== replyMessageId) {
      rememberQuotedMessageFailure(cacheKey);
      return event;
    }
    const structured = data.message;
    const raw = data.raw_message;
    const text = normalizeMessage(structured ?? raw ?? '');
    const images = dedupeImages([
      ...extractImageInputs(structured),
      ...extractImageInputs(raw),
    ]);
    return {
      ...event,
      quotedMessage: {
        messageId: replyMessageId,
        text,
        images,
        userId: senderId,
        nickname: String(data.sender?.card || data.sender?.nickname || data.nickname || ''),
        verified: true, scope: conversationKey(event), accountId: account,
        isSelf: Boolean(account && senderId === account),
      },
    };
  } catch (error) {
    rememberQuotedMessageFailure(cacheKey);
    console.warn('[onebot] 无法读取引用消息，保留本地回退内容:', error?.message || error);
    return event;
  }
}

export function prepareOneBotDelivery(event, text, options = {}) {
  // Long command output, such as /w help and /w prompt show, is sent as a QQ
  // merged-forward card so it does not occupy the whole group chat screen.
  if (options.forwardNodes?.length) {
    const endpoint = event.type === 'private' ? '/send_private_forward_msg' : '/send_group_forward_msg';
    const body = event.type === 'private'
      ? { user_id: Number(event.userId), messages: options.forwardNodes }
      : { group_id: Number(event.groupId), messages: options.forwardNodes };

    return {endpoint, body, facts: deliveryFacts(event, options.forwardNodes, true, resolveMessageSource(event, options))};
  }

  const endpoint = event.type === 'private' ? '/send_private_msg' : '/send_group_msg';
  const explicitReplyToMessageId = String(options.replyToMessageId || '').trim();
  const automaticReplyToMessageId = options.suppressReply === true
    ? ''
    : event?.source === 'onebot' && event?.type === 'group' && event?.replyToCurrentMessage === true
      ? String(event.messageId || '').trim()
      : '';
  const replyToMessageId = explicitReplyToMessageId || automaticReplyToMessageId;
  const shouldQuote = event.type === 'group' && replyToMessageId;
  const senderQq = String(event.userId || '').trim();
  const alreadyMentionsSender = senderQq && String(text || '').includes(`[CQ:at,qq=${senderQq}]`);
  const message = shouldQuote
    ? `[CQ:reply,id=${replyToMessageId}]${options.mentionSender !== false && senderQq && !alreadyMentionsSender ? `[CQ:at,qq=${senderQq}] ` : ''}${text}`
    : text;
  const body = event.type === 'private'
    ? { user_id: Number(event.userId), message }
    : { group_id: Number(event.groupId), message };

  return {endpoint, body, facts: deliveryFacts(event, message, false, resolveMessageSource(event, options))};
}

async function sendOneBotMessageInner(event, text, options = {}, prepared = prepareOneBotDelivery(event, text, options)) {
  if (options.signal?.aborted) throw new OneBotDeliveryError('发送已取消', 'confirmed_failure');
  const db = readDb();
  const baseUrl = db.settings.oneBotHttpUrl;
  if (!baseUrl) throw new Error('OneBot HTTP 地址未配置。');
  const response = await fetchWithTimeout(`${baseUrl.replace(/\/$/, '')}${prepared.endpoint}`, {
    method: 'POST',
    headers: oneBotHeaders(db),
    signal: options.signal,
    body: JSON.stringify(prepared.body)
  });
  const payload = await assertOneBotSuccess(response, '发送 QQ 消息失败');
  return deliveryResult(payload);
}

export async function sendOneBotMessage(event, text, options = {}) {
  const startedAt = Date.now();
  const prepared = prepareOneBotDelivery(event, text, options);
  const outboundId = tryBeginOutboundMessage(readDb(), event, text, {...options, deliveryFacts: prepared.facts});
  try {
    const result = await sendOneBotMessageInner(event, text, options, prepared);
    if (outboundId) finishOutboundMessage(outboundId, result?.outcome || 'unknown', result?.messageId);
    const latencyMs = Date.now() - startedAt;
    if (result?.outcome === 'accepted_unknown') {
      recordSendAcceptedUnknown(latencyMs);
      connectionStatus.recordEvent('send_accepted_unknown', { latencyMs, messageId: result.messageId });
    } else {
      recordSendSuccess(latencyMs);
      connectionStatus.recordEvent('send_confirmed', { latencyMs, messageId: result?.messageId });
    }
    return result;
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const deliveryOutcome = error?.deliveryOutcome === 'confirmed_failure' ? 'confirmed_failure' : 'unknown';
    if (outboundId) finishOutboundMessage(outboundId, deliveryOutcome);
    if (deliveryOutcome === 'confirmed_failure') recordSendError(error, latencyMs);
    else recordSendUnknown(error, latencyMs);
    connectionStatus.recordEvent(deliveryOutcome === 'confirmed_failure' ? 'send_failed' : 'send_unknown', {
      outcome: deliveryOutcome,
      error: String(error?.message || error).slice(0, 300),
      latencyMs,
    });
    throw error;
  }
}

function syncHealth() {
  const s = connectionStatus.snapshot();
  setOneBotConnected(s.connected);
  setOneBotDetail({
    transportConnected: s.transportConnected,
    apiReachable: s.apiReachable,
    accountOnline: s.accountOnline,
    heartbeatFresh: s.heartbeatFresh,
    heartbeatGood: s.heartbeatGood,
    lastHeartbeatAt: s.lastHeartbeatAt,
    lastGetStatusAt: s.lastGetStatusAt,
    lastGetStatusError: s.lastGetStatusError,
    reconnectCount: s.reconnectCount,
    lastReconnectAt: s.lastReconnectAt,
  });
  setOneBotError(s.lastError || '');
}

let statusProbeActive = false;
export async function probeGetStatus() {
  if (statusProbeActive) return;
  let db;
  try {
    db = readDb();
  } catch {
    return;
  }
  const baseUrl = db?.settings?.oneBotHttpUrl;
  if (!baseUrl) return;
  statusProbeActive = true;
  try {
    const response = await fetchWithTimeout(`${String(baseUrl).replace(/\/$/, '')}/get_status`, {
        method: 'POST',
        headers: oneBotHeaders(db),
        body: '{}',
      });
    if (!response.ok) throw new Error(`get_status HTTP ${response.status}`);
    const body = await response.text();
    let payload = null;
    try {
      payload = JSON.parse(body);
    } catch {
      // Invalid JSON handled below as a failed probe.
    }
    const echo = parseOneBotEcho(payload);
    if (echo.kind !== 'ok') {
      // Invalid envelopes and async echoes cannot confirm QQ status; reporting
      // them as ok:true kept the observer blind to real failures (finding F12).
      throw new Error(echo.detail || 'get_status 回执无法确认结果');
    }
    const data = payload?.data || {};
    connectionStatus.applyGetStatus({
      ok: true,
      online: typeof data.online === 'boolean' ? data.online : undefined,
      good: typeof data.good === 'boolean' ? data.good : undefined,
    });
  } catch (error) {
    connectionStatus.applyGetStatus({
      ok: false,
      error: String(error?.message || error),
    });
  } finally {
    statusProbeActive = false;
  }
  syncHealth();
}

function ensureStatusProbe() {
  if (statusProbeTimer) return;
  statusProbeTimer = setInterval(() => {
    void probeGetStatus();
  }, 30_000);
  statusSampleTimer = setInterval(() => {
    connectionStatus.sampleNow();
    resetRecentGroupSample();
  }, 60_000);
  statusProbeTimer.unref?.();
  statusSampleTimer.unref?.();
}

export async function handleOneBotEvent(event, sendMessage = sendOneBotMessage) {
  if (observeSelfMessage(event)) return { consumed: true, selfMessage: true };
  if (event?.post_type !== 'message') {
    return { consumed: false, ignored: true };
  }

  return runInboundTask('onebot.event', () => handleOneBotEventAdmitted(event, sendMessage));
}

async function handleOneBotEventAdmitted(event, sendMessage = sendOneBotMessage) {

  // Normalize once before either routing path. Bot replies can arrive in a
  // private chat or in the configured group, and their image segments must be
  // preserved for the pending tool call instead of being discarded.
  let normalized = oneBotToInternal(event);
  normalized = await hydrateQuotedMessage(normalized);
  const resolved = tryResolveBotResponse(readDb(), {
    userId: normalized.userId,
    type: normalized.type,
    groupId: normalized.type === 'group' ? normalized.groupId : undefined,
    text: normalized.text,
    images: normalized.images || [],
    messageId: normalized.messageId
  });
  if (resolved) {
    return { consumed: true, botResponse: true };
  }

  const result = await processIncomingAdmitted(normalized, sendMessage);
  return { consumed: false, botResponse: false, result };
}

export function connectOneBot() {
  reconnectEnabled = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearReconnectStableTimer();

  let db;
  try {
    db = readDb();
  } catch (error) {
    connectionStatus.markTransportError(`读取配置失败：${String(error?.message || error)}`);
    syncHealth();
    scheduleReconnect();
    return;
  }

  const url = db.settings.oneBotWsUrl;
  if (!url) {
    // Close a stale socket too: reporting "disconnected" while the old WS is
    // still open and receiving events would make health lie in both directions.
    if (ws) {
      const previous = ws;
      ws = null;
      closeSocketQuietly(previous);
      connectionStatus.markTransportClosed(1000, 'connect called without WS URL');
    } else {
      connectionStatus.markTransportError('没有填写 OneBot WebSocket 地址');
    }
    syncHealth();
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch {
    if (ws) {
      const previous = ws;
      ws = null;
      closeSocketQuietly(previous);
      connectionStatus.markTransportClosed(1000, 'connect called with invalid WS URL');
    } else {
      connectionStatus.markTransportError(`OneBot WebSocket 地址无效：${url}`);
    }
    syncHealth();
    return;
  }
  if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
    if (ws) {
      const previous = ws;
      ws = null;
      closeSocketQuietly(previous);
      connectionStatus.markTransportClosed(1000, 'connect called with unsupported WS protocol');
    } else {
      connectionStatus.markTransportError(`OneBot WebSocket 地址必须使用 ws:// 或 wss://（当前：${parsedUrl.protocol}）`);
    }
    syncHealth();
    return;
  }

  if (ws) {
    const previous = ws;
    ws = null;
    closeSocketQuietly(previous);
    connectionStatus.markTransportClosed(1000, 'replaced by new connection');
    syncHealth();
  }

  try {
    ws = new WebSocket(
      url,
      db.settings.oneBotAccessToken
        ? { headers: { Authorization: `Bearer ${db.settings.oneBotAccessToken}` } }
        : undefined,
    );
  } catch (error) {
    ws = null;
    connectionStatus.markTransportError(`OneBot WebSocket 创建失败：${String(error?.message || error)}`);
    syncHealth();
    scheduleReconnect();
    return;
  }

  ws.on('open', () => {
    armReconnectStableTimer();
    connectionStatus.markTransportOpen();
    syncHealth();
    ensureStatusProbe();
  });

  ws.on('message', async (data) => {
    try {
      const event = JSON.parse(data.toString());
      if (event?.post_type === 'meta_event') {
        if (event.meta_event_type === 'heartbeat') {
          connectionStatus.handleHeartbeat(event.status || {});
        } else {
          connectionStatus.recordEvent('meta_event', {
            meta_event_type: String(event.meta_event_type || ''),
          });
        }
        syncHealth();
        return;
      }
      if (event?.post_type === 'message' && event.group_id) {
        recordGroupActivity(String(event.group_id));
      }
      const snap = connectionStatus.markEventReceived();
      setOneBotEvent(snap.lastEventAt);
      await handleOneBotEvent(event, sendOneBotMessage);
    } catch (error) {
      connectionStatus.recordEvent('ws_message_error', {
        error: String(error?.message || error).slice(0, 300),
      });
      syncHealth();
    }
  });

  ws.on('close', (code, reason) => {
    clearReconnectStableTimer();
    connectionStatus.markTransportClosed(code, reason?.toString?.());
    syncHealth();
    scheduleReconnect();
  });

  ws.on('error', (error) => {
    clearReconnectStableTimer();
    connectionStatus.markTransportError(error.message);
    syncHealth();
    scheduleReconnect();
  });
}

export function shutdownOneBot() {
  reconnectEnabled = false;
  reconnectAttempt = 0;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  clearReconnectStableTimer();
  if (statusProbeTimer) {
    clearInterval(statusProbeTimer);
    statusProbeTimer = null;
  }
  if (statusSampleTimer) {
    clearInterval(statusSampleTimer);
    statusSampleTimer = null;
  }
  if (ws) {
    const previous = ws;
    ws = null;
    closeSocketQuietly(previous);
    connectionStatus.markTransportClosed(1000, 'shutdown');
  }
  connectionStatus.recordEvent('shutdown', {});
  syncHealth();
}
