import { parseScoreMods } from '../bot/commands/scoreArgs.js';

const fields = {
  bp: ['bp_rank'],
  bp_range: ['bp_start', 'bp_end'],
  recent_play: [],
  recent_pass: [],
  beatmap_score: ['beatmap_id', 'mods'],
} as const;

type Source = keyof typeof fields;
export const scoreCardSources = Object.keys(fields) as Source[];
export type ScoreCardArgs =
  | { source: 'bp'; rank: number }
  | { source: 'bp_range'; start: number; end: number }
  | { source: 'recent_play' | 'recent_pass' }
  | { source: 'beatmap_score'; beatmapId: number; mods?: string[] };

function positiveInteger(value: unknown, name: string, max: number): number {
  // Text-form tool calls encode integers as strings.
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error(`${name} 必须是 1 到 ${max} 之间的整数`);
  }
  return n;
}

/** Used at both entry points, including internal callers that bypass the tool guard. */
export function parseScoreCardArgs(args: Record<string, unknown>): ScoreCardArgs {
  if (typeof args.source !== 'string' || !Object.hasOwn(fields, args.source)) {
    throw new Error('成绩卡需要有效的 source，可选 ' + scoreCardSources.join('、'));
  }
  const source = args.source as Source;
  const allowed = new Set<string>(['capability', 'username', 'source', ...fields[source]]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new Error(`${source} 成绩卡不接受 ${key} 参数`);
  }
  switch (source) {
    case 'bp':
      return { source, rank: positiveInteger(args.bp_rank, 'bp_rank', 100) };
    case 'bp_range': {
      const start = positiveInteger(args.bp_start, 'bp_start', 100);
      const end = positiveInteger(args.bp_end, 'bp_end', 100);
      if (end < start) throw new Error('BP 范围起点不能大于终点');
      return { source, start, end };
    }
    case 'recent_play':
    case 'recent_pass':
      return { source };
    case 'beatmap_score': {
      const beatmapId = positiveInteger(args.beatmap_id, 'beatmap_id', 2_147_483_647);
      if (args.mods === undefined) return { source, beatmapId };
      if (typeof args.mods !== 'string') throw new Error('mods 应为字符串，如 HDHR');
      const codes = args.mods.startsWith('+') ? args.mods.slice(1) : args.mods;
      if (codes.length > 16) throw new Error('Mod 组合最多 16 个字符');
      return { source, beatmapId, mods: parseScoreMods(codes) };
    }
  }
}
