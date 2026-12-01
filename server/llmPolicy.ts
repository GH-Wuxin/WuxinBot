import { AsyncLocalStorage } from 'node:async_hooks';
import { traceEvent } from './requestTrace.js';

export const LLM_DISABLED_MESSAGE = '全局 LLM 已关闭';

export class LlmDisabledError extends Error {
  readonly code = 'LLM_DISABLED';

  constructor() {
    super(LLM_DISABLED_MESSAGE);
    this.name = 'LlmDisabledError';
  }
}

type LlmSettingsView = { settings?: { llmEnabled?: boolean } };

export function isLlmEnabled(db: LlmSettingsView): boolean {
  return db?.settings?.llmEnabled !== false;
}

let modelController = new AbortController();

export function setLlmExecutionEnabled(enabled: boolean): void {
  if (!enabled && !modelController.signal.aborted) modelController.abort(new LlmDisabledError());
  if (enabled && modelController.signal.aborted) modelController = new AbortController();
}

interface TurnPolicy {
  deadline: number;
  calls: number;
  maxCalls: number;
  fallbackKeys: Set<string>;
  kind: 'foreground' | 'background';
  modelSignal: AbortSignal;
}
const context = new AsyncLocalStorage<TurnPolicy>();

function currentModelSignal(): AbortSignal {
  return context.getStore()?.modelSignal || modelController.signal;
}

export function llmWorkAllowed(db: LlmSettingsView): boolean {
  return isLlmEnabled(db) && !currentModelSignal().aborted;
}

export function llmRequestSignal(db: LlmSettingsView, caller?: AbortSignal): AbortSignal {
  if (!isLlmEnabled(db)) throw new LlmDisabledError();
  const signal = currentModelSignal();
  signal.throwIfAborted();
  return caller ? AbortSignal.any([signal, caller]) : signal;
}

let activeInvocations = 0;
let activeBackgroundInvocations = 0;
const MAX_CONCURRENT_INVOCATIONS = 4;
const MAX_WAITING_INVOCATIONS = 32;
// Detached memory/profile work must not consume every model slot. One
// background call is enough to keep those features progressing while leaving
// the remaining slots available for actual group/private replies.
const MAX_BACKGROUND_CONCURRENT = 1;
const MAX_BACKGROUND_WAITING = 8;

type SlotWaiter = {
  turn?: TurnPolicy;
  timeoutMs: number;
  enqueuedAt: number;
  timer: NodeJS.Timeout;
  signal: AbortSignal;
  abort: () => void;
  resolve: (reservation: ReturnType<typeof createReservation>) => void;
  reject: (error: Error) => void;
};

const slotWaiters: SlotWaiter[] = [];

function invocationKind(turn: TurnPolicy | undefined): 'foreground' | 'background' {
  return turn?.kind === 'background' ? 'background' : 'foreground';
}

function capacityAvailable(kind: 'foreground' | 'background'): boolean {
  return activeInvocations < MAX_CONCURRENT_INVOCATIONS
    && (kind !== 'background' || activeBackgroundInvocations < MAX_BACKGROUND_CONCURRENT);
}

function turnRemainingMs(turn: TurnPolicy | undefined, timeoutMs: number) {
  return turn ? turn.deadline - Date.now() : timeoutMs;
}

function assertReservationAllowed(turn: TurnPolicy | undefined, timeoutMs: number) {
  const remainingMs = turnRemainingMs(turn, timeoutMs);
  if (remainingMs <= 0 || (turn && turn.calls >= turn.maxCalls)) {
    throw new Error('LLM_TURN_BUDGET_EXHAUSTED: 本轮模型调用次数或总时限已达到上限');
  }
  return remainingMs;
}

function createReservation(turn: TurnPolicy | undefined, timeoutMs: number, waitedMs = 0) {
  const remainingMs = assertReservationAllowed(turn, timeoutMs);
  const kind = invocationKind(turn);
  if (turn) turn.calls++;
  activeInvocations++;
  if (kind === 'background') activeBackgroundInvocations++;
  let released = false;
  const deadline = Date.now() + Math.min(Math.max(1, timeoutMs), remainingMs);
  traceEvent('MODEL', 'llm_budget_reserved', {
    calls: turn?.calls,
    maxCalls: turn?.maxCalls,
    remainingMs,
    waitedMs: Math.max(0, waitedMs),
  });
  return {
    remainingMs: () => Math.max(0, deadline - Date.now()),
    release: () => {
      if (released) return;
      released = true;
      activeInvocations = Math.max(0, activeInvocations - 1);
      if (kind === 'background') activeBackgroundInvocations = Math.max(0, activeBackgroundInvocations - 1);
      drainSlotWaiters();
    },
  };
}

function removeSlotWaiter(waiter: SlotWaiter) {
  const index = slotWaiters.indexOf(waiter);
  if (index >= 0) slotWaiters.splice(index, 1);
}

function cleanupSlotWaiter(waiter: SlotWaiter) {
  clearTimeout(waiter.timer);
  waiter.signal.removeEventListener('abort', waiter.abort);
}

function drainSlotWaiters() {
  while (activeInvocations < MAX_CONCURRENT_INVOCATIONS && slotWaiters.length > 0) {
    // Foreground work always wins over detached background work. A background
    // waiter is considered only when its dedicated slot is available.
    const foregroundIndex = slotWaiters.findIndex((waiter) => invocationKind(waiter.turn) === 'foreground');
    const backgroundIndex = slotWaiters.findIndex((waiter) => invocationKind(waiter.turn) === 'background');
    const index = foregroundIndex >= 0
      ? foregroundIndex
      : activeBackgroundInvocations < MAX_BACKGROUND_CONCURRENT
        ? backgroundIndex
        : -1;
    if (index < 0) break;
    const waiter = slotWaiters.splice(index, 1)[0];
    cleanupSlotWaiter(waiter);
    try {
      waiter.signal.throwIfAborted();
      waiter.resolve(createReservation(waiter.turn, waiter.timeoutMs, Date.now() - waiter.enqueuedAt));
    } catch (error) {
      waiter.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

export function withLlmTurnPolicy<T>(fn: () => T, limits = { maxCalls: 12, timeoutMs: 180_000 }): T {
  return context.run({ deadline: Date.now() + limits.timeoutMs, calls: 0, maxCalls: limits.maxCalls, fallbackKeys: new Set(),
    kind: 'foreground', modelSignal: currentModelSignal() }, fn);
}

export function reserveLlmInvocation(timeoutMs: number) {
  currentModelSignal().throwIfAborted();
  const turn = context.getStore();
  assertReservationAllowed(turn, timeoutMs);
  if (!capacityAvailable(invocationKind(turn))) {
    throw new Error('LLM_CAPACITY_EXHAUSTED: 模型并发已满，请稍后重试');
  }
  return createReservation(turn, timeoutMs);
}

/**
 * Async admission path for production calls. The legacy synchronous function
 * above intentionally keeps its fail-fast contract for low-level callers and
 * tests; model requests use this path so a short burst does not turn into a
 * false provider failure merely because all slots are briefly occupied.
 */
export function waitForLlmInvocation(timeoutMs: number, signal = currentModelSignal()) {
  signal.throwIfAborted();
  const turn = context.getStore();
  const remainingMs = assertReservationAllowed(turn, timeoutMs);
  const kind = invocationKind(turn);
  if (capacityAvailable(kind)) {
    return Promise.resolve(createReservation(turn, timeoutMs));
  }
  const backgroundWaiting = slotWaiters.filter((waiter) => invocationKind(waiter.turn) === 'background').length;
  if (slotWaiters.length >= MAX_WAITING_INVOCATIONS
    || (kind === 'background' && backgroundWaiting >= MAX_BACKGROUND_WAITING)) {
    throw new Error('LLM_CAPACITY_EXHAUSTED: 模型等待队列已满，请稍后重试');
  }

  const waitMs = Math.max(1, Math.min(Math.max(1, timeoutMs), remainingMs));
  return new Promise<ReturnType<typeof createReservation>>((resolve, reject) => {
    const waiter: SlotWaiter = {
      turn,
      timeoutMs,
      enqueuedAt: Date.now(),
      timer: undefined as unknown as NodeJS.Timeout,
      resolve,
      reject,
      signal,
      abort: () => {
        removeSlotWaiter(waiter);
        cleanupSlotWaiter(waiter);
        reject(signal.reason);
      },
    };
    waiter.timer = setTimeout(() => {
      removeSlotWaiter(waiter);
      cleanupSlotWaiter(waiter);
      reject(new Error('LLM_CAPACITY_EXHAUSTED: 模型并发已满，等待资源超时，请稍后重试'));
    }, waitMs);
    waiter.timer.unref?.();
    signal.addEventListener('abort', waiter.abort, { once: true });
    slotWaiters.push(waiter);
    drainSlotWaiters();
  });
}

export function getLlmAdmissionStats() {
  return {
    active: activeInvocations,
    waiting: slotWaiters.length,
    backgroundActive: activeBackgroundInvocations,
    backgroundWaiting: slotWaiters.filter((waiter) => invocationKind(waiter.turn) === 'background').length,
    maxConcurrent: MAX_CONCURRENT_INVOCATIONS,
    maxWaiting: MAX_WAITING_INVOCATIONS,
    maxBackgroundConcurrent: MAX_BACKGROUND_CONCURRENT,
    maxBackgroundWaiting: MAX_BACKGROUND_WAITING,
  };
}

export function assertLlmTurnActive() {
  currentModelSignal().throwIfAborted();
  const turn = context.getStore();
  if (turn && Date.now() >= turn.deadline) throw new Error('LLM_TURN_BUDGET_EXHAUSTED: 本轮总时限已达到上限');
}

/**
 * Run detached work without the caller's turn budget.
 *
 * AsyncLocalStorage propagates into async work started inside the turn, so a
 * background profile refresh used to inherit the inbound message's 12-call /
 * 180s budget. Under any burst (a global recalculation queues hundreds of
 * profiles) that budget is spent at once and nearly every refresh fails with
 * LLM_TURN_BUDGET_EXHAUSTED while the recalculation counter still advances -
 * a silent mass failure. Detached work is instead bounded by the model
 * admission gate (concurrency + waiting cap) and its own per-call timeout.
 */
export function runDetachedFromTurnPolicy<T>(task: () => T): T {
  return context.run({
    deadline: Number.POSITIVE_INFINITY,
    calls: 0,
    maxCalls: Number.POSITIVE_INFINITY,
    fallbackKeys: new Set(),
    kind: 'background',
    modelSignal: currentModelSignal(),
  }, task);
}

// Same-turn fallback memory is enough to avoid repeatedly hitting a known
// failed transport. A new user turn can retry after login/settings recover.
export function markTurnFallback(key: string) { context.getStore()?.fallbackKeys.add(key); }
export function hasTurnFallback(key: string) { return context.getStore()?.fallbackKeys.has(key) || false; }
