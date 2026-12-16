import {createHash} from 'node:crypto';
import { traceEvent } from '../requestTrace.js';
import { getUserBestScores, getUserById } from '../osu/api.js';
import { normalizedScoreMods } from '../osu/scoreMetrics.js';
import {
  getSkillProfilerIdentity,
  normalizeSkillProfilerIdentity,
  skillProfilerConcurrency,
  skillProfilerAxisValue,
  requestSkillProfilerAnalysisCachedWithFetch,
  scanSkillProfilerBeatmaps,
  prefetchSkillProfilerBeatmaps,
  type SkillProfilerBeatmapPrefetchResult,
  type SkillProfilerIdentity,
} from './skillProfiler.js';
import { reservePlayerAnalysis } from './playerAnalysisQueue.js';
import { saveAndGetCqCode } from './render.js';
import { renderPlayerSkillComparisonCard, renderPlayerSkillProfileCard } from './playerSkillComparisonCard.js';
import { lookupSkillByOsuId } from './skills.js';
import { getPlayerBars, refreshPlayerPPlus, PPlusError } from '../osu/pplus.js';
import type { PPlusBars } from '../osu/pplus.js';
import { PLAYER_SKILL_TITLE_POLICY_ID, PLAYER_SKILL_TITLES } from './playerSkillTitles.js';
export { PLAYER_SKILL_TITLE_POLICY_ID, PLAYER_SKILL_TITLES } from './playerSkillTitles.js';
import {
  PLAYER_SKILL_AXIS_LABELS as SHARED_PLAYER_SKILL_AXIS_LABELS,
  PLAYER_SKILL_AXIS_ORDER,
} from './playerSkillAxes.js';

export const PLAYER_SKILL_AXES = PLAYER_SKILL_AXIS_ORDER;

export type PlayerSkillAxis = typeof PLAYER_SKILL_AXES[number];

export const PLAYER_SKILL_TIERS = ['BEGINNER', 'PLAYER', 'EXPERT', 'WORLD_CLASS'] as const;
export type PlayerSkillTier = typeof PLAYER_SKILL_TIERS[number];
export type PlayerSkillRatingStatus = 'RATED' | 'INSUFFICIENT_EVIDENCE';

export const PLAYER_SKILL_ARCHETYPES = [
  'ALL_ROUNDER',
  'AIM',
  'JUMP',
  'FLOW',
  'PRECISION',
  'CONTROL',
  'FLOW_SPEED',
  'SPEED',
  'RHYTHM',
  'STAMINA',
  'ENDURANCE',
  'READING',
  'TECH',
] as const;
export type PlayerSkillArchetype = typeof PLAYER_SKILL_ARCHETYPES[number];

export const PLAYER_SKILL_QUALITY_POLICY_ID = 'ACC_COMBO_QUALITY_V03';

export const PLAYER_SKILL_ARCHETYPE_LABELS: Readonly<Record<PlayerSkillArchetype, string>> = {
  ALL_ROUNDER: 'All-Rounder',
  AIM: 'Aim',
  JUMP: 'Jump Aim',
  FLOW: 'Flow Aim',
  PRECISION: 'Precision Aim',
  CONTROL: 'Aim Control',
  FLOW_SPEED: 'Flow Speed',
  SPEED: 'Speed',
  RHYTHM: 'Rhythm Control',
  STAMINA: 'Stamina',
  ENDURANCE: 'Endurance',
  READING: 'Reading',
  TECH: 'Technical',
};

export const PLAYER_SKILL_AXIS_LABELS = SHARED_PLAYER_SKILL_AXIS_LABELS;

const SUPPORTED_PROFILER_MODS = new Set(['NF', 'EZ', 'HD', 'HR', 'SD', 'HT', 'DT', 'PF']);
const PROFILER_MOD_ORDER = ['NF', 'EZ', 'HD', 'HR', 'SD', 'DT', 'HT', 'PF'];

interface WeightedValue {
  value: number;
  weight: number;
}

export interface ScoreAchievementQuality {
  accuracy: number;
  comboRatio: number;
  missRate: number;
  fullCombo: boolean;
  accuracyQuality: number;
  comboQuality: number;
  missQuality: number;
  overall: number;
}

export interface AnalyzedBp {
  rank: number;
  beatmapId: number;
  title?: string;
  version?: string;
  mods: string[];
  pp: number;
  accuracy: number;
  weight: number;
  scoreQuality?: ScoreAchievementQuality;
  axes: Record<PlayerSkillAxis, number>;
  demandAxes?: Record<PlayerSkillAxis, number>;
  demandScale?: 'unified' | 'v040_axis' | 'mixed';
  primaryType: string;
}

const PLAYER_PROFILE_LIMIT = 50;
const BP_RANK_DECAY = 0.95;
const PROFILE_ANALYSIS_CONCURRENCY = skillProfilerConcurrency();
const PLAYER_PROFILE_CACHE_TTL_MS = 30 * 60_000;
const playerProfileCache = new Map<string, { at: number; payload: Record<string, unknown> }>();
const playerProfileRevisions = new Map<number, number>();
const playerRefreshInflight = new Map<number, Promise<PlayerProfileRefreshResult>>();
type PlayerPPlusResult = { bars: PPlusBars | null; error?: Error };
const playerPPlusInflight = new Map<number, Promise<PlayerPPlusResult>>();
const STAR_EQUIVALENT_PLAYER_AXES = new Set<PlayerSkillAxis>([
  'aim_control',
  'jump_aim',
  'spatial_precision',
  'flow_aim',
  'raw_speed',
  'finger_control',
  'reading',
]);

/**
 * PP+ initialization can be much slower than the local map-demand lookup.
 * Keep it as a separate per-player lane so `/w info` can overlap both jobs,
 * while concurrent requests for the same player share one aggregate call.
 */
function getCachedPlayerPPlus(osuId: number): Promise<PlayerPPlusResult> {
  const existing = playerPPlusInflight.get(osuId);
  if (existing) {
    traceEvent('TOOL', 'PP+：合并同一玩家的进行中计算', { status: 'running', osuId });
    return existing;
  }
  traceEvent('TOOL', 'PP+：开始计算玩家六维', { status: 'running', osuId });
  const pending = getPlayerBars(osuId)
    .then((bars) => {
      traceEvent('TOOL', 'PP+：玩家六维计算完成', {
        status: bars ? 'completed' : 'error',
        osuId,
      });
      return { bars };
    })
    .catch((error) => {
      traceEvent('TOOL', 'PP+：玩家六维不可用', {
        status: 'error',
        osuId,
        error: String(error?.message || error).slice(0, 160),
      });
      // Settle the parallel lane without an unhandled rejection while BP50
      // runs, then propagate the failure when assembling the final result.
      return { bars: null, error: error instanceof Error ? error : new Error(String(error)) };
    })
    .finally(() => {
      if (playerPPlusInflight.get(osuId) === pending) playerPPlusInflight.delete(osuId);
    });
  playerPPlusInflight.set(osuId, pending);
  return pending;
}

async function attachCurrentPlayerPPlus(
  payload: Record<string, unknown>,
  cacheKey: string,
  pplusPromise: Promise<PlayerPPlusResult>,
): Promise<Record<string, unknown>> {
  const { bars, error } = await pplusPromise;
  if (error) throw error;
  if (!bars) throw new PPlusError('NO_SCORES', 'PP+ 暂无可计算的标准模式成绩，无法生成完整画像。');
  const enriched = { ...payload, ppPlus: bars };
  const cached = playerProfileCache.get(cacheKey);
  if (cached?.payload === payload) {
    // Attaching PP+ is not a new BP analysis. Preserve its original age, and
    // never let a late response replace a newer profile from /w update.
    playerProfileCache.set(cacheKey, { at: cached.at, payload: enriched });
  }
  return enriched;
}

export type AggregatedPlayerAxis = {
  key: PlayerSkillAxis;
  label: string;
  ceiling: number;
  median: number;
};

export interface PlayerSkillIdentity {
  status: PlayerSkillRatingStatus;
  tier: PlayerSkillTier | null;
  archetype: PlayerSkillArchetype;
  title: string;
  tierScore: number;
}

export interface PlayerSkillEvidenceSummary {
  sampleCount: number;
  effectiveSampleSize: number;
}

type PreparedBpScore = {
  score: any;
  rank: number;
  beatmapId: number;
  mods: string[] | null;
};

export interface PreparedPlayerSkillProfile {
  osuId: number;
  revision: number;
  safeLimit: number;
  cacheKey: string;
  profilerIdentity: SkillProfilerIdentity;
  user: any;
  scores: any[];
  readyScores: PreparedBpScore[];
  missingScores: PreparedBpScore[];
  otherScores: PreparedBpScore[];
  prefetch: Promise<SkillProfilerBeatmapPrefetchResult>;
  cachedPayload?: Record<string, unknown>;
}

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function smoothstep(value: number): number {
  const bounded = clamp01(value);
  return bounded * bounded * (3 - 2 * bounded);
}

function scoreHitObjectCount(score: any): number {
  const statistics = score?.statistics || {};
  const counts = [
    statistics.count_300 ?? statistics.great,
    statistics.count_100 ?? statistics.ok,
    statistics.count_50 ?? statistics.meh,
    statistics.count_miss ?? statistics.miss,
  ].map((value) => Math.max(0, Number(value || 0)));
  return counts.reduce((sum, value) => sum + value, 0);
}

function estimatedBeatmapMaxCombo(score: any, objectCount: number): number {
  const reported = Math.max(0, Number(score?.beatmap?.max_combo || 0));
  if (reported > 0) return reported;
  const circles = Math.max(0, Number(score?.beatmap?.count_circles || 0));
  const sliders = Math.max(0, Number(score?.beatmap?.count_sliders || 0));
  const spinners = Math.max(0, Number(score?.beatmap?.count_spinners || 0));
  // The v2 best-score response does not expose beatmap.max_combo. A standard
  // slider contributes its head, tail and usually at least part of one repeat /
  // tick chain, so 2.5 is a deliberately conservative estimator. This keeps a
  // low-combo hard-map pass from looking like an FC merely because hit-object
  // count is much smaller than real combo.
  const estimated = circles + sliders * 2.5 + spinners;
  return estimated > 0 ? Math.max(objectCount, estimated) : objectCount;
}

export function scoreAchievementQuality(score: any): ScoreAchievementQuality {
  const rawAccuracy = Math.max(0, Number(score?.accuracy || 0));
  const accuracy = rawAccuracy > 1 ? rawAccuracy / 100 : rawAccuracy;
  const objectCount = scoreHitObjectCount(score);
  const maximumCombo = estimatedBeatmapMaxCombo(score, objectCount);
  const comboDenominator = maximumCombo > 0 ? maximumCombo : objectCount;
  const comboRatio = comboDenominator > 0
    ? clamp01(Number(score?.max_combo || 0) / comboDenominator)
    : 0;
  const missCount = Math.max(0, Number(score?.statistics?.count_miss ?? score?.statistics?.miss ?? 0));
  const missRate = objectCount > 0 ? clamp01(missCount / objectCount) : (missCount > 0 ? 1 : 0);
  const fullCombo = missCount === 0 && (score?.perfect === true || comboRatio >= 0.985);
  const accuracyQuality = smoothstep((accuracy - 0.75) / 0.245)
    * Math.exp(-10 * Math.max(0, 0.97 - accuracy));
  const comboQuality = Math.sqrt(comboRatio) * Math.sqrt(Math.min(1, comboRatio / 0.50));
  const missQuality = Math.exp(-missRate * 36);
  const overall = clamp01(accuracyQuality * 0.40 + comboQuality * (0.55 + 0.05 * missQuality));
  return {
    accuracy: rounded(accuracy * 100, 2),
    comboRatio: rounded(comboRatio, 3),
    missRate: rounded(missRate, 4),
    fullCombo,
    accuracyQuality: rounded(accuracyQuality, 3),
    comboQuality: rounded(comboQuality, 3),
    missQuality: rounded(missQuality, 3),
    overall: rounded(overall, 3),
  };
}

const AXIS_QUALITY_WEIGHTS: Readonly<Record<PlayerSkillAxis, readonly [number, number, number]>> = {
  aim_control: [0.25, 0.70, 0.05],
  jump_aim: [0.15, 0.80, 0.05],
  spatial_precision: [0.25, 0.70, 0.05],
  flow_aim: [0.25, 0.70, 0.05],
  raw_speed: [0.65, 0.30, 0.05],
  finger_control: [0.65, 0.30, 0.05],
  stamina: [0.55, 0.40, 0.05],
  endurance: [0.35, 0.60, 0.05],
  reading: [0.30, 0.65, 0.05],
};

export function demonstratedAxisValue(axis: PlayerSkillAxis, demand: number, quality: ScoreAchievementQuality): number {
  const demandValue = Math.max(0, Number(demand || 0));
  const [accuracyWeight, comboWeight, missWeight] = AXIS_QUALITY_WEIGHTS[axis];
  const evidence = clamp01(
    quality.accuracyQuality * accuracyWeight
    + quality.comboQuality * (comboWeight + quality.missQuality * missWeight)
  );
  // A pass on a hard map still proves something, so the score never erases the
  // map demand. It cannot, however, claim the full demand without a convincing
  // ACC/combo/miss result. Repeated strong maps can still establish a specialty.
  const achievementMultiplier = 0.50 + 0.50 * Math.pow(evidence, 0.85);
  // Low ACC and low combo are a joint failure signal. On extreme maps, keeping
  // a fixed percentage of raw demand lets a barely survived pass inflate the
  // player ceiling forever. A reciprocal denominator makes that contribution
  // approach a finite ceiling as demand rises, while one weak signal alone does
  // not trigger the same collapse.
  const jointFailure = (1 - quality.accuracyQuality) * (1 - quality.comboQuality);
  const extremeDemandLoad = Math.max(0, demandValue - 6) / 4;
  const reciprocalRetention = 1 / (1 + 1.25 * jointFailure * extremeDemandLoad);

  // Accuracy excellence also rewards non-FCs. Miss only refines combo evidence;
  // it no longer supplies a separate source of demonstrated ability.
  // Exponential excellence: 99% -> 4%, SS -> 15%, with increasing slope.
  // Continue the same curve below 99% until it reaches zero (about 98.682%).
  const accuracyBonus = Math.max(0, 0.04
    + 0.11 * Math.expm1(Math.min(100, quality.accuracy) - 99) / Math.expm1(1));
  const fullComboBonus = quality.fullCombo ? 0.04 * quality.accuracyQuality : 0;
  const excellenceBonus = 1 + accuracyBonus + fullComboBonus;
  return demandValue * achievementMultiplier * reciprocalRetention * excellenceBonus;
}

export function bpRankWeight(rank: number): number {
  return BP_RANK_DECAY ** Math.max(0, Math.floor(Number(rank) || 1) - 1);
}

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

export function weightedQuantile(values: WeightedValue[], quantile: number): number | null {
  const sorted = values
    .filter((item) => Number.isFinite(item.value) && Number.isFinite(item.weight) && item.weight > 0)
    .sort((left, right) => left.value - right.value);
  if (!sorted.length) return null;
  const total = sorted.reduce((sum, item) => sum + item.weight, 0);
  const target = Math.max(0, Math.min(1, quantile)) * total;
  let cumulative = 0;
  for (const item of sorted) {
    cumulative += item.weight;
    if (cumulative >= target) return item.value;
  }
  return sorted[sorted.length - 1].value;
}

export function scoreMods(score: any): string[] {
  const normalized = normalizedScoreMods(score);
  if (normalized.includes('FL')) throw new Error('FL_UNSUPPORTED');
  return [...new Set(normalized
    .map((mod) => mod === 'NC' ? 'DT' : mod)
    .filter((mod) => SUPPORTED_PROFILER_MODS.has(mod)))]
    .sort((left, right) => PROFILER_MOD_ORDER.indexOf(left) - PROFILER_MOD_ORDER.indexOf(right));
}

export function rounded(value: number, digits = 1): number {
  const multiplier = 10 ** digits;
  return Math.round(value * multiplier) / multiplier;
}

function playerAxisStrength(axis: AggregatedPlayerAxis): number {
  return axis.ceiling * 0.68 + axis.median * 0.32;
}

function playerWorldStrength(axis: AggregatedPlayerAxis): number {
  const ceilingCap = STAR_EQUIVALENT_PLAYER_AXES.has(axis.key) ? 10 : 8.8;
  return Math.min(axis.ceiling, ceilingCap) * 0.68 + axis.median * 0.32;
}

function pairIncludes(pair: ReadonlySet<PlayerSkillAxis>, left: PlayerSkillAxis, right: PlayerSkillAxis): boolean {
  return pair.size === 2 && pair.has(left) && pair.has(right);
}

function singleAxisArchetype(axis: PlayerSkillAxis): PlayerSkillArchetype {
  if (axis === 'jump_aim') return 'JUMP';
  if (axis === 'flow_aim') return 'FLOW';
  if (axis === 'spatial_precision') return 'PRECISION';
  if (axis === 'aim_control') return 'CONTROL';
  if (axis === 'raw_speed') return 'SPEED';
  if (axis === 'finger_control') return 'RHYTHM';
  if (axis === 'stamina') return 'STAMINA';
  if (axis === 'endurance') return 'ENDURANCE';
  return 'READING';
}

function pairedAxisArchetype(top: PlayerSkillAxis, second: PlayerSkillAxis): PlayerSkillArchetype {
  const pair = new Set<PlayerSkillAxis>([top, second]);
  if (pairIncludes(pair, 'flow_aim', 'raw_speed')) return 'FLOW_SPEED';
  if (pairIncludes(pair, 'flow_aim', 'finger_control')) return 'TECH';
  if (
    pairIncludes(pair, 'jump_aim', 'spatial_precision')
    || pairIncludes(pair, 'jump_aim', 'aim_control')
    || pairIncludes(pair, 'jump_aim', 'flow_aim')
    || pairIncludes(pair, 'aim_control', 'spatial_precision')
    || pairIncludes(pair, 'flow_aim', 'aim_control')
    || pairIncludes(pair, 'flow_aim', 'spatial_precision')
  ) {
    return 'AIM';
  }
  if (pairIncludes(pair, 'raw_speed', 'finger_control')) return 'RHYTHM';
  if (
    pairIncludes(pair, 'raw_speed', 'stamina')
    || pairIncludes(pair, 'raw_speed', 'endurance')
  ) {
    return 'SPEED';
  }
  if (
    pairIncludes(pair, 'flow_aim', 'stamina')
    || pairIncludes(pair, 'flow_aim', 'endurance')
  ) {
    return 'FLOW';
  }
  if (pairIncludes(pair, 'stamina', 'endurance')) return 'ENDURANCE';
  if (
    pairIncludes(pair, 'reading', 'finger_control')
    || pairIncludes(pair, 'reading', 'aim_control')
    || pairIncludes(pair, 'reading', 'spatial_precision')
  ) {
    return 'TECH';
  }
  return singleAxisArchetype(top);
}

export function inferPlayerSkillIdentity(
  axes: AggregatedPlayerAxis[],
  evidence: PlayerSkillEvidenceSummary = { sampleCount: 50, effectiveSampleSize: 50 },
): PlayerSkillIdentity {
  if (!axes.length) throw new Error('PLAYER_SKILL_IDENTITY_NO_AXES');
  const ranked = [...axes]
    .map((axis) => ({ ...axis, strength: playerAxisStrength(axis) }))
    .sort((left, right) => (
      right.strength - left.strength
      || PLAYER_SKILL_AXES.indexOf(left.key) - PLAYER_SKILL_AXES.indexOf(right.key)
    ));
  const top = ranked[0];
  const second = ranked[1] || top;
  const breadth = ranked[Math.min(6, ranked.length - 1)].strength;
  const tierScore = top.strength;

  let archetype: PlayerSkillArchetype;
  if (top.strength - breadth <= 0.8) {
    archetype = 'ALL_ROUNDER';
  } else {
    const coPrimary = top.strength - second.strength <= 1.0
      && second.strength >= top.strength * 0.82;
    archetype = coPrimary
      ? pairedAxisArchetype(top.key, second.key)
      : singleAxisArchetype(top.key);
  }

  const rated = evidence.sampleCount >= 12 && evidence.effectiveSampleSize >= 10;
  if (!rated) {
    return {
      status: 'INSUFFICIENT_EVIDENCE',
      tier: null,
      archetype,
      title: 'UNRATED',
      tierScore: rounded(tierScore, 2),
    };
  }

  let tier: PlayerSkillTier;
  if (tierScore < 3.5) {
    tier = 'BEGINNER';
  } else {
    // World titles require a full-enough profile in addition to the P80/P50
    // shape.  The first route rewards an exceptional repeated specialty; the
    // second covers genuinely world-class broad players whose axes stay just
    // below 10 instead of requiring artificial overflow.
    const worldSupport = evidence.sampleCount >= 30 && evidence.effectiveSampleSize >= 20;
    const exceptionalSpecialty = ranked.slice(0, 2).some((axis) => {
      if (STAR_EQUIVALENT_PLAYER_AXES.has(axis.key)) {
        // Overflow remains visible on the card, but it must not let four narrow
        // outliers manufacture a world title without a strong BP50 baseline.
        return axis.ceiling >= 10 && playerWorldStrength(axis) >= 9;
      }
      return axis.ceiling >= 8.8 && playerWorldStrength(axis) >= 8.2;
    });
    const broadWorldClass = top.ceiling >= 9
      && top.median >= 6.5
      && playerWorldStrength(top) >= 8.5
      && playerWorldStrength(second) >= 7.5;
    if (worldSupport && (exceptionalSpecialty || broadWorldClass)) tier = 'WORLD_CLASS';
    else if (tierScore >= 6.5) tier = 'EXPERT';
    else tier = 'PLAYER';
  }
  return {
    status: 'RATED',
    tier,
    archetype,
    title: PLAYER_SKILL_TITLES[archetype][tier],
    tierScore: rounded(tierScore, 2),
  };
}

export function playerProfileCacheKey(
  osuId: number,
  limit: number,
  identity: SkillProfilerIdentity,
): string {
  const normalizedIdentity = normalizeSkillProfilerIdentity(identity);
  return JSON.stringify([
    PLAYER_SKILL_TITLE_POLICY_ID,
    PLAYER_SKILL_QUALITY_POLICY_ID,
    normalizedIdentity.algorithmId,
    normalizedIdentity.mapDemandVersion,
    normalizedIdentity.analysisSchemaVersion,
    normalizedIdentity.axisSchemaVersion,
    normalizedIdentity.unifiedSchemaVersion,
    normalizedIdentity.unifiedScaleId,
    normalizedIdentity.unifiedCalibrationKey,
    normalizedIdentity.mapDemandCalibrationId,
    osuId,
    limit,
  ]);
}

export function aggregatePlayerSkillProfile(analyzed: AnalyzedBp[]): {
  axes: AggregatedPlayerAxis[];
  primaryAxes: string[];
  profileType: string;
  profileTitle: string;
  profileStatus: PlayerSkillRatingStatus;
  profileTier: PlayerSkillTier | null;
  profileArchetype: PlayerSkillArchetype;
  profileTierScore: number;
} {
  if (!analyzed.length) throw new Error('PLAYER_SKILL_PROFILE_NO_VALID_BP');
  const axes = PLAYER_SKILL_AXES.map((axis) => {
    const samples = analyzed.map((item) => ({ value: item.axes[axis], weight: item.weight }));
    // BP50 is evidence, not a complete ability test. The weighted 80th percentile
    // keeps a player's demonstrated strengths visible without letting one outlier
    // dictate the whole card. The weighted median is the breadth/normal polygon.
    const ceiling = weightedQuantile(samples, 0.80) ?? 0;
    const median = weightedQuantile(samples, 0.50) ?? 0;
    return {
      key: axis,
      label: PLAYER_SKILL_AXIS_LABELS[axis],
      // Keep the real aggregate. The renderer owns the non-linear overflow
      // projection; 10 remains the reference frame, not a destructive clamp.
      ceiling: rounded(Math.max(0, ceiling)),
      median: rounded(Math.max(0, median)),
    };
  });
  const primaryAxes = [...axes]
    .sort((left, right) => playerAxisStrength(right) - playerAxisStrength(left))
    .slice(0, 2)
    .map((axis) => axis.label);
  const positiveWeights = analyzed
    .map((item) => Number(item.weight))
    .filter((weight) => Number.isFinite(weight) && weight > 0);
  const weightSum = positiveWeights.reduce((sum, weight) => sum + weight, 0);
  const squaredWeightSum = positiveWeights.reduce((sum, weight) => sum + weight * weight, 0);
  const effectiveSampleSize = squaredWeightSum > 0 ? weightSum * weightSum / squaredWeightSum : 0;
  const identity = inferPlayerSkillIdentity(axes, {
    sampleCount: analyzed.length,
    effectiveSampleSize,
  });
  return {
    axes,
    primaryAxes,
    // Keep type and title separate: type names the aggregate specialty, while
    // title adds the evidence tier.  Neither is a vote over per-map labels.
    profileType: PLAYER_SKILL_ARCHETYPE_LABELS[identity.archetype],
    profileTitle: identity.title,
    profileStatus: identity.status,
    profileTier: identity.tier,
    profileArchetype: identity.archetype,
    profileTierScore: identity.tierScore,
  };
}

export async function preparePlayerSkillProfile(osuId: number, limit = PLAYER_PROFILE_LIMIT, options: { force?: boolean } = {}): Promise<PreparedPlayerSkillProfile> {
  const safeLimit = Math.max(1, Math.min(PLAYER_PROFILE_LIMIT, Math.floor(limit)));
  const revision = playerProfileRevisions.get(osuId) || 0;
  traceEvent('TOOL', 'Skill：读取 BP 与玩家资料', { status: 'running', osuId, requested: safeLimit });
  const profilerIdentity = await getSkillProfilerIdentity();
  const cacheKey = playerProfileCacheKey(osuId, safeLimit, profilerIdentity);
  const cached = playerProfileCache.get(cacheKey);
  if (!options.force && cached && Date.now() - cached.at < PLAYER_PROFILE_CACHE_TTL_MS) {
    traceEvent('TOOL', 'Skill：读取已完成画像缓存', { status: 'completed', osuId });
    return {
      osuId,
      revision,
      safeLimit,
      cacheKey,
      profilerIdentity,
      user: null,
      scores: [],
      readyScores: [],
      missingScores: [],
      otherScores: [],
      prefetch: Promise.resolve({
        supported: true, requested: 0, alreadyAvailable: 0, missing: 0, downloaded: 0, failed: [],
      }),
      cachedPayload: cached.payload,
    };
  }
  const [user, scores] = await Promise.all([
    getUserById(osuId, 'osu', options),
    getUserBestScores(osuId, 'osu', safeLimit, options),
  ]);
  const limitedScores = scores.slice(0, safeLimit);
  const preparedScores: PreparedBpScore[] = limitedScores.map((score: any, index: number) => {
    const beatmapId = Number(score?.beatmap?.id || score?.beatmap_id || 0);
    let mods: string[] | null = null;
    try { mods = scoreMods(score); } catch { /* preserve the existing per-score failure path */ }
    return { score, rank: index + 1, beatmapId, mods };
  });
  const scanIds = preparedScores
    .filter((entry) => Number.isSafeInteger(entry.beatmapId) && entry.beatmapId > 0 && entry.mods !== null)
    .map((entry) => entry.beatmapId);
  let preflight = { supported: false, available: [] as number[], missing: [] as number[] };
  try {
    preflight = await scanSkillProfilerBeatmaps(scanIds);
  } catch (error: any) {
    traceEvent('TOOL', 'Skill：BP预扫描不可用，回退按图处理', {
      status: 'running', osuId, reason: String(error?.message || error).slice(0, 160),
    });
  }
  const available = new Set(preflight.available);
  const missing = new Set(preflight.missing);
  const readyScores = preparedScores.filter((entry) => preflight.supported && available.has(entry.beatmapId));
  const missingScores = preparedScores.filter((entry) => preflight.supported && missing.has(entry.beatmapId));
  const otherScores = preparedScores.filter((entry) => !readyScores.includes(entry) && !missingScores.includes(entry));
  traceEvent('TOOL', 'Skill：BP预扫描完成', {
    status: 'running', osuId, total: preparedScores.length,
    available: readyScores.length, missing: missingScores.length,
  });
  const prefetch = preflight.supported
    ? prefetchSkillProfilerBeatmaps([...missing], [...missing])
      .then((result) => {
        traceEvent('TOOL', 'Skill：缺失谱面预取完成', {
          status: 'running', osuId, requested: result.requested,
          downloaded: result.downloaded, failed: result.failed.length,
        });
        return result;
      })
    : Promise.resolve({
      supported: false, requested: 0, alreadyAvailable: 0, missing: 0, downloaded: 0, failed: [],
    });
  return {
    osuId,
    revision,
    safeLimit,
    cacheKey,
    profilerIdentity,
    user,
    scores: limitedScores,
    readyScores,
    missingScores,
    otherScores,
    prefetch,
  };
}

export async function buildPreparedPlayerSkillProfile(
  prepared: PreparedPlayerSkillProfile,
  options: { cache?: boolean } = {},
): Promise<Record<string, unknown>> {
  if (prepared.cachedPayload) return prepared.cachedPayload;
  const { osuId, safeLimit, cacheKey, profilerIdentity, user } = prepared;
  const analyzed: AnalyzedBp[] = [];
  const failures: Array<{ rank: number; beatmapId: number; reason: string }> = [];
  const modCounts = new Map<string, number>();
  const demandScaleCounts = new Map<string, number>();
  const total = prepared.scores.length;
  const batchStarted = Date.now();
  let completed = 0;
  let failed = 0;

  const scoreResults: Array<any> = [];
  const analyzeBatch = async (entries: PreparedBpScore[]) => {
    if (!entries.length) return;
    const batchResults = await mapLimit(entries, PROFILE_ANALYSIS_CONCURRENCY, async (entry) => {
      const { score, rank, beatmapId } = entry;
      let result: any;
    try {
      if (!Number.isSafeInteger(beatmapId) || beatmapId <= 0) throw new Error('BEATMAP_ID_MISSING');
      const mods = scoreMods(score);
      const modLabel = mods.length ? mods.join('') : 'NM';
      const analysis = await requestSkillProfilerAnalysisCachedWithFetch(beatmapId, mods, profilerIdentity);
      if (analysis?.status !== 'OK' || !analysis?.axes) throw new Error(`ANALYSIS_${analysis?.status || 'INVALID'}`);
      const quality = scoreAchievementQuality(score);
      const demandAxes = {} as Record<PlayerSkillAxis, number>;
      const demonstratedAxes = {} as Record<PlayerSkillAxis, number>;
      const demandScales = new Set<'unified' | 'v040_axis'>();
      for (const axis of PLAYER_SKILL_AXES) {
        const measurement = skillProfilerAxisValue(analysis, axis);
        const value = measurement.value;
        if (value === null) throw new Error(`AXIS_${axis.toUpperCase()}_MISSING`);
        demandScales.add(measurement.scale);
        demandAxes[axis] = value;
        demonstratedAxes[axis] = demonstratedAxisValue(axis, value, quality);
      }
      result = { ok: true as const, modLabel, analyzed: {
        rank,
        beatmapId,
        title: String(score?.beatmapset?.title || analysis?.beatmap?.title || `BID ${beatmapId}`),
        version: String(score?.beatmap?.version || analysis?.beatmap?.version || ''),
        mods,
        pp: finite(score?.pp) || 0,
        accuracy: quality.accuracy,
        weight: bpRankWeight(rank),
        scoreQuality: quality,
        axes: demonstratedAxes,
        demandAxes,
        demandScale: demandScales.size === 1 ? [...demandScales][0] : 'mixed',
        primaryType: String(analysis?.archetype?.primary_type || 'BALANCED'),
      } satisfies AnalyzedBp };
    } catch (error: any) {
      failed += 1;
      result = { ok: false as const, failure: { rank, beatmapId, reason: String(error?.message || error).slice(0, 160) } };
    } finally {
      completed += 1;
      traceEvent('TOOL', `Skill：已处理 ${completed}/${total}${failed ? `（失败 ${failed}）` : ''}`, {
        status: 'running', durationMs: Date.now() - batchStarted,
        osuId, rank, beatmapId, completed, total, failed,
      });
    }
      return result;
    });
    scoreResults.push(...batchResults);
  };

  // Existing .osu files go first. Missing files are downloaded concurrently in
  // the separate prefetch lane and only join the analysis batch afterwards.
  await analyzeBatch(prepared.readyScores);
  await prepared.prefetch;
  await analyzeBatch(prepared.missingScores);
  await analyzeBatch(prepared.otherScores);
  for (const result of scoreResults) {
    if (result.ok) {
      analyzed.push(result.analyzed);
      modCounts.set(result.modLabel, (modCounts.get(result.modLabel) || 0) + 1);
      const scale = result.analyzed.demandScale || 'v040_axis';
      demandScaleCounts.set(scale, (demandScaleCounts.get(scale) || 0) + 1);
    } else {
      failures.push(result.failure);
    }
  }

  const aggregate = aggregatePlayerSkillProfile(analyzed);
  const stats: any = user.statistics || {};
  const storedSkill = lookupSkillByOsuId(osuId, 'osu');
  const payload = {
    generatedAt: new Date().toISOString(),
    player: {
      osuId: user.id,
      username: user.username,
      avatarUrl: user.avatar_url,
      coverUrl: user.cover_url || user.avatar_url,
      countryCode: user.country_code || '',
      isActive: user.is_active,
      isDeleted: user.is_deleted,
      isRanked: stats.is_ranked,
      lastVisit: user.last_visit || null,
      globalRank: finite(stats.global_rank),
      countryRank: finite(stats.country_rank),
      pp: finite(stats.pp),
      accuracy: finite(stats.hit_accuracy),
    },
    sample: {
      requested: safeLimit,
      valid: analyzed.length,
      failed: failures.length,
      failures,
      averageScoreQuality: rounded(
        analyzed.reduce((sum, item) => sum + Number(item.scoreQuality?.overall || 0), 0) / Math.max(1, analyzed.length),
        3,
      ),
      bpRankDecay: BP_RANK_DECAY,
      modCounts: [...modCounts.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([mods, count]) => ({ mods, count })),
      demandScales: [...demandScaleCounts.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([scale, count]) => ({ scale, count })),
    },
    profile: {
      methodology: 'BP50 score-adjusted demand · attached unified star-equivalent scale when available · reciprocal low-ACC×low-combo hard-demand penalty · exponential ACC excellence 99%=4%, SS=15% + FC ≤4% · miss refines combo only · 0.95^(rank-1) · weighted P80/P50 · aggregate specialty four-tier title',
      primaryAxes: aggregate.primaryAxes,
      profileType: aggregate.profileType,
      profileTitle: aggregate.profileTitle,
      profileStatus: aggregate.profileStatus,
      profileTier: aggregate.profileTier,
      profileArchetype: aggregate.profileArchetype,
      profileTierScore: aggregate.profileTierScore,
      titlePolicy: PLAYER_SKILL_TITLE_POLICY_ID,
      qualityPolicy: PLAYER_SKILL_QUALITY_POLICY_ID,
      profilerIdentity,
      axes: aggregate.axes,
    },
    ppPlus: storedSkill?.ppPlus || null,
    rows: analyzed,
  };
  // Reuse successful per-map results, but retry an incomplete batch next time.
  if (options.cache !== false && failures.length === 0 && prepared.revision === (playerProfileRevisions.get(osuId) || 0)) {
    playerProfileCache.set(cacheKey, { at: Date.now(), payload });
  }
  return payload;
}

export type ProfileStage = '读取资料' | '等待刷新' | '排队' | '分析 BP50' | '等待 PP+' | '绘制画像';
export type ProfileListener = (stage:ProfileStage,ahead?:number)=>void;
interface ProfileJob {
  promise: Promise<Record<string,unknown>>;
  listeners:Set<ProfileListener>;
  stage:ProfileStage;
  ahead?:number;
}
const playerProfileInflight = new Map<string,ProfileJob>();

// Share lookup, preflight and downloads as well as the computation. Only
// ready, uncached profiles enter the serial Python worker queue.
export async function buildPlayerSkillProfilePayload(osuId:number,limit=PLAYER_PROFILE_LIMIT,notify?:ProfileListener): Promise<Record<string,unknown>> {
  const refreshing=playerRefreshInflight.get(osuId);
  if(refreshing){ notify?.('等待刷新');await refreshing; }
  const key=[osuId,limit,playerProfileRevisions.get(osuId)||0].join(':');
  const existing=playerProfileInflight.get(key);
  if(existing){
    if(notify){
      existing.listeners.add(notify);
      notify(existing.stage,existing.ahead);
    }
    return existing.promise;
  }
  const job:ProfileJob={listeners:new Set(notify?[notify]:[]),stage:'读取资料',promise:null};
  function report(stage:ProfileStage,ahead?:number){
    job.stage=stage;
    job.ahead=ahead;
    for(const fn of job.listeners)fn(stage,ahead);
  }
  job.promise=Promise.resolve().then(async()=>{
    report('读取资料');
    const start=Date.now();
    let ppDone=false;
    const pp=getCachedPlayerPPlus(osuId).finally(()=>{ppDone=true;traceEvent('TOOL','PP+ 等待结束',{durationMs:Date.now()-start});});
    const prepared=await preparePlayerSkillProfile(osuId,limit);
    traceEvent('TOOL','玩家资料准备完成',{durationMs:Date.now()-start,cached:!!prepared.cachedPayload});
    let payload=prepared.cachedPayload;
    if(!payload){
      const queued=Date.now();
      const ticket=reservePlayerAnalysis(osuId);
      if(ticket.position>1)report('排队',ticket.position-1);
      payload=await ticket.run(async()=>{
        report('分析 BP50');
        const begin=Date.now();
        traceEvent('TOOL','Skill：开始计算当前玩家',{status:'running',queuePosition:ticket.position,durationMs:begin-queued});
        const data=await buildPreparedPlayerSkillProfile(prepared);
        traceEvent('TOOL','Skill：BP50 分析完成',{durationMs:Date.now()-begin});
        return data;
      });
    }
    if(!ppDone)report('等待 PP+');
    return attachCurrentPlayerPPlus(payload,prepared.cacheKey,pp);
  }).finally(()=>{playerProfileInflight.delete(key);});
  playerProfileInflight.set(key,job);
  return job.promise;
}

export interface PlayerProfileRefreshResult {
  osuId: number;
  completedAt: string;
  skill: { updated: boolean; valid?: number; requested?: number; error?: string };
  ppPlus: { updated: boolean; error?: string };
}

/** Refresh both sources independently; publish only complete Skill results. */
export async function refreshPlayerSkillProfile(osuId: number): Promise<PlayerProfileRefreshResult> {
  const existing = playerRefreshInflight.get(osuId);
  if (existing) return existing;
  playerProfileRevisions.set(osuId, (playerProfileRevisions.get(osuId) || 0) + 1);
  const pending = Promise.resolve().then(async () => {
    const ticket = reservePlayerAnalysis(osuId);
    const skillJob = (async () => {
      try {
        const prepared = await preparePlayerSkillProfile(osuId, PLAYER_PROFILE_LIMIT, { force: true });
        const payload = await ticket.run(() => buildPreparedPlayerSkillProfile(prepared, { cache: false }));
        const sample = payload.sample as { valid: number; requested: number; failed: number };
        if (!sample.valid || sample.failed) {
          throw new Error(`本次 ${sample.valid}/${sample.requested} 份有效样本${sample.failed ? `，${sample.failed} 份分析失败` : '，暂无可用成绩'}，未替换原画像。`);
        }
        return { prepared, payload, sample };
      } finally {
        ticket.cancel();
      }
    })();
    const [skill, ppPlus] = await Promise.allSettled([skillJob, refreshPlayerPPlus(osuId)]);
    // Also fence out recent-profile work prepared while this refresh ran.
    playerProfileRevisions.set(osuId, (playerProfileRevisions.get(osuId) || 0) + 1);
    if (skill.status === 'fulfilled') {
      for (const [key, entry] of playerProfileCache) {
        if (Number((entry.payload.player as { osuId?: number })?.osuId) === osuId) playerProfileCache.delete(key);
      }
      const { prepared, payload } = skill.value;
      playerProfileCache.set(prepared.cacheKey, {
        at: Date.parse(String(payload.generatedAt)),
        payload: ppPlus.status === 'fulfilled' ? { ...payload, ppPlus: ppPlus.value } : payload,
      });
    }
    const message = (error: unknown) => String(error instanceof Error ? error.message : error).slice(0, 200);
    const result: PlayerProfileRefreshResult = {
      osuId,
      completedAt: new Date().toISOString(),
      skill: skill.status === 'fulfilled'
        ? { updated: true, valid: skill.value.sample.valid, requested: skill.value.sample.requested }
        : { updated: false, error: message(skill.reason) },
      ppPlus: ppPlus.status === 'fulfilled' ? { updated: true } : { updated: false, error: message(ppPlus.reason) },
    };
    traceEvent('TOOL', 'Skill：玩家数据刷新完成', { status: result.skill.updated && result.ppPlus.updated ? 'completed' : 'error', ...result });
    return result;
  });
  playerRefreshInflight.set(osuId, pending);
  try { return await pending; }
  finally { if (playerRefreshInflight.get(osuId) === pending) playerRefreshInflight.delete(osuId); }
}

// Reuse only byte-identical rendering inputs, including PP+, samples and the
// generated timestamp. A refresh cannot serve a card from an earlier payload.
const imageCache = new Map<string,Promise<Buffer>>();
async function renderCached(payload:Record<string,unknown>,draw:()=>Promise<Buffer>){
  const key=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const found=imageCache.get(key);
  if(found)return found;
  const pending=draw();
  imageCache.set(key,pending);
  if(imageCache.size>16)imageCache.delete(imageCache.keys().next().value);
  try{return await pending;}catch(error){if(imageCache.get(key)===pending)imageCache.delete(key);throw error;}
}
export async function renderPlayerSkillProfile(osuId: number, limit = PLAYER_PROFILE_LIMIT,notify?:ProfileListener): Promise<{
  buffer: Buffer;
  cqCode: string;
  payload: Record<string, unknown>;
} | null> {
  const payload = await buildPlayerSkillProfilePayload(osuId, limit, notify);
  notify?.('绘制画像');
  const sample = payload.sample as { valid: number; requested: number; failures: unknown[] };
  traceEvent('TOOL', 'Skill：生成画像图片', {
    status: 'running', valid: sample.valid, requested: sample.requested,
    failures: sample.failures,
  });
  const drawAt=Date.now();
  const buffer = await renderCached(payload,()=>renderPlayerSkillProfileCard(payload));
  traceEvent('TOOL','Skill：画像图片就绪',{durationMs:Date.now()-drawAt});
  return {
    buffer,
    cqCode: saveAndGetCqCode(buffer, 'skill'),
    payload,
  };
}

export async function renderPlayerSkillComparison(leftOsuId: number, rightOsuId: number, limit = PLAYER_PROFILE_LIMIT): Promise<{
  buffer: Buffer;
  cqCode: string;
  payload: Record<string, unknown>;
} | null> {
  const [left, right] = await Promise.all([
    buildPlayerSkillProfilePayload(leftOsuId, limit),
    buildPlayerSkillProfilePayload(rightOsuId, limit),
  ]);
  const payload = { left, right, limit };
  const buffer = await renderCached(payload,()=>renderPlayerSkillComparisonCard(payload));
  return {
    buffer,
    cqCode: saveAndGetCqCode(buffer, 'skill'),
    payload,
  };
}
