// Shared by the model tool schema, argument guard and recommendation engine.
// The model supplies structured limits. The engine compares actual map stats.
const limits = {
  bpm:     { label: 'BPM', min: 1, max: 1000 },
  ar:      { label: 'AR', min: 0, max: 11 },
  cs:      { label: 'CS', min: 0, max: 10 },
  od:      { label: 'OD', min: 0, max: 10 },
  hp:      { label: 'HP', min: 0, max: 10 },
  star:    { label: '星数', min: 0, max: 20 },
  length:  { label: '时长（秒）', min: 1, max: 36000 },
  similar: { label: '同分段人数', min: 0, max: 500 },
} as const;
type Metric = keyof typeof limits;
type Bound = `${Metric}${'Min' | 'Max'}`;
const metrics = Object.keys(limits) as Metric[];
const modFields = {
  forbidMods: '排除这些 Mod 中的任意一个。排除加速填 ["DT"]，也会排除 NC。',
  requireMods: '必须包含所有指定 Mod。只要无 Mod 填 ["NM"]。',
  preferMods: '尽量优先，允许其他组合。只在玩家表达偏好而非硬性要求时使用。',
} as const;
const modKeys = Object.keys(modFields) as (keyof typeof modFields)[];
const knownMods = ['NC', 'DT', 'HD', 'HR', 'HT', 'EZ', 'FL', 'SO', 'NF', 'SD', 'PF', 'NM'];

export type RecommendFilters = Partial<Record<Bound, number>> &
  Partial<Record<keyof typeof modFields, string[]>> & { playable?: boolean };

const properties: Record<string, unknown> = {
  playable: { type: 'boolean', description: '希望在目标玩家能打的范围内时填 true，按该玩家的成绩收紧难度。' },
};
for (const key of metrics) {
  const { label, min, max } = limits[key];
  for (const side of ['Min', 'Max'] as const) {
    properties[key + side] = {
      type: key === 'similar' || key === 'length' ? 'integer' : 'number',
      minimum: min, maximum: max,
      description: label + (side === 'Min' ? '下限（含）' : '上限（含）'),
    };
  }
}
for (const key of modKeys) {
  properties[key] = {
    type: 'array', items: { type: 'string', enum: knownMods }, description: modFields[key],
  };
}

export const recommendFilterSchema = {
  type: 'object',
  description: '仅推图使用。根据当前对话直接填筛选条件，数值按应用 Mod 后计算。两分钟以内填 lengthMax=120，五颗星以内填 starMax=5。组合 Mod 分开填。只填对方要求的字段，无条件可省略。条件矛盾或无法表达时先说明或追问，不要擅自放宽。',
  properties,
  additionalProperties: false,
};

export function candidateHasMod(mods: string[], mod: string): boolean {
  if (mod === 'NM') return mods.length === 0 || mods.every(value => value === 'NM');
  return mods.includes(mod) || (mod === 'DT' && mods.includes('NC')) || (mod === 'SD' && mods.includes('PF'));
}

export function validateRecommendFilters(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'filters 必须是筛选条件对象';
  if (Object.keys(value).some(key => !Object.hasOwn(properties, key))) return 'filters 含有未支持的条件，请按工具参数修正';
  const filters = value as RecommendFilters;
  if ('playable' in filters && typeof filters.playable !== 'boolean') return 'playable 必须是布尔值';
  for (const key of metrics) {
    const { label, min, max } = limits[key];
    const lo = filters[`${key}Min`];
    const hi = filters[`${key}Max`];
    for (const bound of [lo, hi]) {
      if (bound === undefined) continue;
      if (!Number.isFinite(bound) || bound < min || bound > max) return `${label}必须是 ${min} 到 ${max} 之间的数值`;
      if ((key === 'length' || key === 'similar') && !Number.isInteger(bound)) return label + '必须是整数';
    }
    if (lo !== undefined && hi !== undefined && lo > hi) return label + '下限不能大于上限';
  }
  for (const key of modKeys) {
    const mods = filters[key];
    if (mods !== undefined && (!Array.isArray(mods) || mods.some(mod => !knownMods.includes(mod)))) {
      return key + ' 必须是支持的 Mod 数组，组合请拆开填写';
    }
  }
  const wanted = [...(filters.requireMods || []), ...(filters.preferMods || [])];
  if (wanted.length && filters.forbidMods?.some(mod => candidateHasMod(wanted, mod) || wanted.includes(mod))) {
    return '要求或偏好的 Mod 与排除条件冲突';
  }
  if ((wanted.includes('NM') && wanted.some(mod => mod !== 'NM')) ||
      (wanted.includes('HR') && wanted.includes('EZ')) ||
      (wanted.includes('HT') && candidateHasMod(wanted, 'DT'))) return '指定的 Mod 无法同时使用';
  return null;
}

export function isEmptyFilters(filters?: RecommendFilters | null): boolean {
  return !filters || !filters.playable && !modKeys.some(key => filters[key]?.length)
    && !metrics.some(key => filters[`${key}Min`] !== undefined || filters[`${key}Max`] !== undefined);
}

// Order of JSON fields and Mod names has no effect on the requested maps.
export function recommendFilterKey(filters?: RecommendFilters): string {
  if (!filters || isEmptyFilters(filters)) return '';
  const entries = Object.entries(filters).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify(entries.map(([key, value]) => [key, Array.isArray(value) ? [...new Set(value)].sort() : value]));
}

export function applyModBpm(baseBpm: number, mods: string[] = []): number {
  if (!Number.isFinite(baseBpm) || baseBpm <= 0) return baseBpm;
  const set = new Set((mods || []).map((m) => String(m).toUpperCase()));
  let multiplier = 1;
  if (set.has('DT') || set.has('NC')) multiplier *= 1.5;
  if (set.has('HT')) multiplier *= 0.75;
  return Math.round(baseBpm * multiplier * 100) / 100;
}

export function splitModCombo(combo: string): string[] | null {
  const out: string[] = [];
  let rest = String(combo || '').toUpperCase();
  while (rest) {
    const hit = knownMods.find((mod) => rest.startsWith(mod));
    if (!hit) return null;
    out.push(hit);
    rest = rest.slice(hit.length);
  }
  return out.length ? out : null;
}

// ── Mod-adjusted stat conversion ──
//
// The osu! API v2 /beatmaps/{id}/attributes endpoint only returns star rating
// and strain metrics; AR/CS/OD/HP are NOT included. Filtering against
// mod-adjusted values therefore requires converting the beatmap's base stats
// with the standard stable formulas (difficulty mods first, then speed mods).

export interface BaseBeatmapStats {
  ar: number;
  cs: number;
  od: number;
  hp: number;
  bpm: number;
  length: number;
}

export interface ModAdjustedStats {
  ar: number;
  cs: number;
  od: number;
  hp: number;
  bpm: number;
  length: number;
}

function approachTimeFromAr(ar: number): number {
  return ar <= 5 ? 1800 - 120 * ar : 1200 - 150 * (ar - 5);
}

function arFromApproachTime(ms: number): number {
  if (ms <= 1200) return 5 + (1200 - ms) / 150;
  return (1800 - ms) / 120;
}

function hitWindow300FromOd(od: number): number {
  return 80 - 6 * od;
}

function odFromHitWindow(ms: number): number {
  return (80 - ms) / 6;
}

const round1 = (v: number): number => Math.round(v * 10) / 10;

export function applyModStats(base: BaseBeatmapStats, mods: string[] = []): ModAdjustedStats {
  const set = new Set((mods || []).map((m) => String(m).toUpperCase()));
  let ar = Number(base.ar) || 0;
  let cs = Number(base.cs) || 0;
  let od = Number(base.od) || 0;
  let hp = Number(base.hp) || 0;
  let bpm = Number(base.bpm) || 0;
  let length = Number(base.length) || 0;

  if (set.has('HR')) {
    ar = Math.min(10, ar * 1.4);
    od = Math.min(10, od * 1.4);
    cs = Math.min(10, cs * 1.3);
    hp = Math.min(10, hp * 1.4);
  }
  if (set.has('EZ')) {
    ar = ar * 0.5;
    od = od * 0.5;
    cs = cs * 0.5;
    hp = hp * 0.5;
  }

  let speed = 1;
  if (set.has('DT') || set.has('NC')) speed = 1.5;
  else if (set.has('HT')) speed = 0.75;
  if (speed !== 1) {
    ar = arFromApproachTime(approachTimeFromAr(ar) / speed);
    od = odFromHitWindow(hitWindow300FromOd(od) / speed);
    bpm = bpm * speed;
    length = length / speed;
  }

  ar = Math.min(11, Math.max(0, ar));
  od = Math.min(10, Math.max(0, od));
  cs = Math.min(10, Math.max(0, cs));
  hp = Math.min(10, Math.max(0, hp));
  return {
    ar: round1(ar),
    cs: round1(cs),
    od: round1(od),
    hp: round1(hp),
    bpm: Math.round(bpm * 100) / 100,
    length: Math.round(length),
  };
}

export function describeFilters(filters: RecommendFilters): string {
  const parts: string[] = [];
  for (const key of metrics) {
    const lo = filters[`${key}Min`];
    const hi = filters[`${key}Max`];
    if (lo === undefined && hi === undefined) continue;
    const range = lo === undefined ? `≤${hi}` : hi === undefined ? `≥${lo}` : `${lo}–${hi}`;
    parts.push(`${limits[key].label} ${range}`);
  }
  if (filters.playable) parts.push('能打的范围');
  if (filters.forbidMods?.length) parts.push(`不带 ${filters.forbidMods.join('、')}`);
  if (filters.requireMods?.length) parts.push(`要求 ${filters.requireMods.join('+')}`);
  if (filters.preferMods?.length) parts.push(`偏好 ${filters.preferMods.join('+')}`);
  return parts.join('，');
}
