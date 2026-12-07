import assert from 'node:assert/strict';
import {
  buildPpCalcQuery,
  enrichBpScoresWithSs,
  fetchPpCalcJson,
  formatBpEnrichmentSuffix,
  resolveScoreMode,
  scoreModsJson,
  scoreSliderStats,
} from '../server/bots/beatmapCapabilities.ts';

assert.equal(resolveScoreMode({ build_id: 8795, legacy_score_id: null, legacy_total_score: 0 }), 'lazer');
assert.equal(resolveScoreMode({ build_id: null, legacy_score_id: 0 }), 'stable');
assert.equal(resolveScoreMode({ build_id: null, legacy_score_id: null, legacy_total_score: 12345 }), 'stable');
assert.equal(
  resolveScoreMode({ build_id: 8795, legacy_score_id: 12345 }),
  'unknown',
  'conflicting authoritative fields must stay unknown',
);
assert.equal(
  resolveScoreMode({ started_at: '2026-06-26T02:10:31Z', type: 'solo_score' }),
  'unknown',
  'weak clues must not infer a mode',
);

const modsJson = scoreModsJson({
  mods: [
    { acronym: 'CL', settings: { no_slider_head_accuracy: true } },
    'HR',
    { acronym: 'DT', settings: { speed_change: 1.3 } },
  ],
});
const parsedMods = JSON.parse(modsJson);
assert.deepEqual(parsedMods[0], { acronym: 'CL', settings: { no_slider_head_accuracy: true } });
assert.deepEqual(parsedMods[2], { acronym: 'DT', settings: { speed_change: 1.3 } });

const slider = scoreSliderStats({
  statistics: { large_tick_hit: 248, slider_tail_hit: 633 },
});
assert.deepEqual(slider, { largeTickHits: 248, sliderEndHits: 633 });

const lazerQuery = buildPpCalcQuery(4975644, ['HR', 'DT'], 97.0361, 1212, 7, {
  scoreMode: 'lazer',
  modsJson,
  slider,
});
assert.equal(lazerQuery.get('score_mode'), 'lazer');
assert.equal(lazerQuery.get('mods_json'), modsJson);
assert.equal(lazerQuery.get('large_tick_hits'), '248');
assert.equal(lazerQuery.get('slider_end_hits'), '633');

const stableQuery = buildPpCalcQuery(4975644, ['HR', 'DT'], 97.0361, 1212, 7, {
  scoreMode: 'stable',
  modsJson,
  slider,
});
assert.equal(stableQuery.get('score_mode'), 'stable');
assert.equal(stableQuery.get('large_tick_hits'), null);
assert.equal(stableQuery.get('slider_end_hits'), null);

await assert.rejects(
  () => fetchPpCalcJson(4975644, ['HR'], 97.0361, 1212, 7),
  /必须明确计分模式/,
);

const originalFetch = globalThis.fetch;
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  return {
    ok: true,
    json: async () => ({
      engine: 'rosu',
      calculation: {
        stars: 11.36436028647508,
        estimated_pp: 1215.154051,
        pp_aim: 540.041572,
        pp_speed: 357.812077,
        pp_accuracy: 145.189279,
        pp_reading: null,
        pp_flashlight: null,
        effective_miss_count: 7,
        full_pp: 1654.004627,
        perfect_pp: 1969.360513,
        fc_ladder: { '1.00': 1969.360513 },
      },
      density_26: [1, 2, 3],
    }),
  };
};

try {
  const [lazerEnrichment] = await enrichBpScoresWithSs(
    [{
      beatmapId: 4975644,
      mods: ['HR', 'DT'],
      modsJson,
      scoreMode: 'lazer',
      accuracy: 97.0361,
      combo: 1212,
      misses: 7,
      slider,
    }],
    1,
  );
  assert.equal(lazerEnrichment.scoreMode, 'lazer');
  assert.equal(lazerEnrichment.ssPp, 1969.360513);
  assert.equal(lazerEnrichment.attributes.full_pp, 1654.004627);
  assert.match(calls[0], /score_mode=lazer/);
  assert.match(calls[0], /large_tick_hits=248/);
  assert.match(calls[0], /slider_end_hits=633/);

  const callsBeforeUnknown = calls.length;
  const [unknownEnrichment] = await enrichBpScoresWithSs(
    [{
      beatmapId: 4975644,
      mods: ['HR', 'DT'],
      modsJson,
      scoreMode: 'unknown',
      accuracy: 97.0361,
      combo: 1212,
      misses: 7,
    }],
    1,
  );
  assert.equal(unknownEnrichment.scoreMode, 'unknown');
  assert.equal(unknownEnrichment.ssPp, null);
  assert.equal(calls.length, callsBeforeUnknown, 'unknown mode must not call the calculator');
  assert.match(formatBpEnrichmentSuffix(null, null, null, 'unknown'), /计分模式未知/);
} finally {
  globalThis.fetch = originalFetch;
}

console.log('pp estimate mode verify: ok');
