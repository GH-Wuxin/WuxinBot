import assert from 'node:assert/strict';
import { createTestDataDir, cleanupTestDir } from './test-isolation.mjs';

const dir = createTestDataDir('wuxin-conversation-preparation');
process.env.DATA_DIR = dir;
try {
  const { conversationGuidance } = await import('../server/bot/conversationPreparation.ts');
  const modelFirst = conversationGuidance({
    modelFirstRuntime: true,
    osuSearchEnabled: true,
    hasBotTools: true,
  });
  assert.ok(modelFirst.includes('【Agent 行动约定】'), 'model-first keeps the autonomy guidance');
  assert.ok(modelFirst.includes('取证'), 'model-first still requires evidence');
  assert.equal(modelFirst.includes('可用查询类型：profile'), false, 'model-first does not narrow to the legacy capability list');

  const legacy = conversationGuidance({
    modelFirstRuntime: false,
    osuSearchEnabled: false,
    hasBotTools: true,
  });
  assert.ok(legacy.includes('可用查询类型：') && legacy.includes('recent'), 'legacy keeps the full tool catalog');
  assert.ok(legacy.includes('query_osu'), 'legacy keeps the query_osu contract');

  const empty = conversationGuidance({
    modelFirstRuntime: false,
    osuSearchEnabled: false,
    hasBotTools: false,
  });
  assert.ok(!empty.includes('query_osu'), 'never advertise an unavailable legacy tool');
  const { ensureStore, readDb, updateDb } = await import('../server/store.ts');
  const { conversationReferenceTools } = await import('../server/bot/referenceTools.ts');
  const { buildPrompt } = await import('../server/bot/prompt.ts');
  ensureStore();
  const event = { type: 'private', userId: '11', groupId: 'private', messageId: 'turn',
    text: '把“为什么 HiddenPlayer 的 BP 低 AR 也这么强”翻译成英文', atTargets: [], nickname: 'fixture' };
  updateDb(db => {
    Object.assign(db.settings, { selfQq: '22', ownerQq: '11', tokenSavingMode: false, socialV2Enabled: false });
    db.skillStore = { records: ['SpeakerPlayer', 'HiddenPlayer'].map((osuUsername, index) => ({
      userId: String(11 + index), osuUsername, osuUserId: index + 100, mode: 'osu',
      pp: 100, rank: 100, accuracy: 97, summary: 'snapshot-' + index, lastAnalyzed: new Date().toISOString(),
    })) };
  });
  const db = readDb();
  const system = buildPrompt(db, { groupId: 'private', name: 'test' }, event, { policy: 'owner' })[0].content;
  assert.ok(!system.includes('snapshot-') && !system.includes('osu! 专业知识】'));
  const references = conversationReferenceTools(db, event);
  const run = (name, args, current = db) => references.find(t => t.tool.function.name === name)
    .execute(current, { id: 'call', function: { name, arguments: JSON.stringify(args) } });
  const rules = run('read_osu_reference', { sections: ['ar_detail', 'EZ'] });
  assert.ok(rules.ok && rules.content.includes('AR') && rules.content.includes('EZ'));
  assert.equal(run('read_osu_reference', { sections: ['__proto__'] }).ok, false);
  const snapshot = run('read_skill_snapshot', { mode: 'osu' });
  assert.ok(snapshot.ok && snapshot.content.includes('SpeakerPlayer') && !snapshot.content.includes('HiddenPlayer'));
  assert.equal(run('read_skill_snapshot', { userId: '12' }).ok, false);
  const saving = { ...db, settings: { ...db.settings, tokenSavingMode: true } };
  assert.deepEqual(conversationReferenceTools(saving, event), []);
  assert.equal(run('read_skill_snapshot', {}, saving).ok, false);
  console.log('PASS model-selected local references, snapshot scope, mode switches and live tool guidance');
} finally {
  cleanupTestDir(dir);
}
