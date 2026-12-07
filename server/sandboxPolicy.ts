import { isMainThread, workerData } from 'node:worker_threads';

// A request cannot enable sandbox privileges. Only the dedicated worker has
// the private store and a simulated sender. Default-deny any new action.
export const inSandbox = !isMainThread && workerData?.wuxinSandbox === true;
const queries = new Set(['bp', 'bp_range', 'recent', 'profile', 'recommend', 'beatmap_lookup',
  'pp_calc', 'leaderboard', 'beatmap_skill', 'player_skill', 'recent_skill', 'compare_skill',
  'score_image', 'player_card_image', 'beatmap_card_image', 'beatmap_skill_image',
  'player_skill_image', 'skill_compare_image', 'recent_skill_image', 'bp_type', 'ppplus']);
export function sandboxQueryAllowed(capability: string) {
  return inSandbox && workerData.allowQueries === true && queries.has(capability);
}
