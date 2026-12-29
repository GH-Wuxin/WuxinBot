import { isSystemOwner, readSocialPerson, viewKey } from './state.js';
import { fillSocialNames, socialMemberNames } from './names.js';
export { socialMemberNames } from './names.js';

/** Read-only global scores, optionally restricted to people with a view in this room. */
export function readAffinityRanking(db: any, scope: string | null, limit = 20, names = socialMemberNames(db, scope)) {
  const people = Object.keys(db.socialV2?.people || {}).filter((userId) => !scope || db.socialV2.views[viewKey(scope, userId)])
    .flatMap((userId) => {
      const person = readSocialPerson(db, userId);
      return person && !isSystemOwner(db, person) && person.affinity.kind === 'ordinary'
        ? [{ userId, nickname: names.get(userId) || userId, score: Number(person.affinity.score.toFixed(1)) }] : [];
    })
    .sort((a, b) => b.score - a.score || a.userId.localeCompare(b.userId, 'en', { numeric: true }));
  let rank = 0;
  const ranked = people.map((person, index) => {
    if (index === 0 || person.score !== people[index - 1].score) rank = index + 1;
    return { ...person, rank };
  });
  const ownerId = String(db.settings.ownerQq || '');
  const count = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 20;
  return { scope: scope || 'global', total: ranked.length, entries: ranked.slice(0, count),
    owner: ownerId ? { userId: ownerId, nickname: names.get(ownerId) || 'Owner', label: '特殊' } : null };
}

/** Resolve only the displayed rows. Names never participate in scoring or tie-breaking. */
export async function loadAffinityRanking(db: any, scope: string | null, limit = 20, extraIds: string[] = []) {
  const names = socialMemberNames(db, scope);
  const ranking = readAffinityRanking(db, scope, limit, names);
  const ids = ranking.entries.map(row => row.userId);
  if (ranking.owner && !scope) ids.push(ranking.owner.userId);
  await fillSocialNames(db, scope, [...ids, ...extraIds], names);
  for (const row of ranking.entries) row.nickname = names.get(row.userId) || row.userId;
  if (ranking.owner) ranking.owner.nickname = names.get(ranking.owner.userId) || 'Owner';
  return { ranking, names };
}
