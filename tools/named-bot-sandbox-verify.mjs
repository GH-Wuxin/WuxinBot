// Drive real chat routing with a controlled model. All requests stay local.
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDataDir, assertNotProduction, productionDbSnapshot, verifyProductionDbUnchanged, cleanupTestDir } from './test-isolation.mjs';

const testDataDir = createTestDataDir('wuxin-namedbot');
process.env.DATA_DIR = testDataDir;
assertNotProduction(testDataDir);
const prodBefore = productionDbSnapshot();
const { ensureStore, updateDb } = await import('../server/store.ts');
const { processIncoming } = await import('../server/bot.ts');
const { matchQuickCommand } = await import('../server/bot/quickRouter.ts');
ensureStore();

const requests = [];
let planned;
let answer;
const llmServer = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  const invoke = requests.length === 1 && planned;
  const message = invoke
    ? { role: 'assistant', content: '', tool_calls: [{ id: 'chosen', type: 'function', function: planned }] }
    : { role: 'assistant', content: answer };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    id: 'fixture', object: 'chat.completion', model: 'mock',
    choices: [{ index: 0, message, finish_reason: invoke ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 },
  }));
});
await new Promise((r) => llmServer.listen(0, '127.0.0.1', r));
const llmPort = llmServer.address().port;

const BOTS = ['yumu', 'kanon', 'hydrant', 'lazybot'].map((id, index) => ({
  id,
  name: ['雨沐', '猫猫', '消防栓', 'LazyBot'][index],
  description: 'osu! data',
  qq: '',
  channel: 'internal',
  enabled: true,
  commands: [{ name: 'bp', trigger: '/bp', description: 'best plays', params: [], returns: 'image' }],
}));
const ownerId = '900000021';
const botId = '900000022';

function setupFixture() {
  updateDb((db) => {
    db.settings.ownerQq = ownerId;
    db.settings.selfQq = botId;
    db.settings.botNames = '小深,bot,pippi';
    db.settings.llmProvider = 'openai-compatible';
    db.settings.apiKey = 'fixture-key';
    db.settings.deepseekApiKey = 'fixture-key';
    db.settings.apiBaseUrl = `http://127.0.0.1:${llmPort}/v1`;
    db.settings.deepseekApiBaseUrl = `http://127.0.0.1:${llmPort}/v1`;
    db.settings.enableAutoModel = false;
    db.settings.thinkingNoticeMode = 'off';
    db.settings.memoryEnabled = false;
    db.settings.socialV2Enabled = false;
    db.settings.tokenSavingMode = false;
    db.settings.model = 'mock';
    db.settings.presenceEnabled = false;
    db.settings.pippiProgressReplies = false;
    db.settings.levelUpNotifyEnabled = false;
    db.settings.osuSearchEnabled = false;
    db.settings.botRegistry = { updatedAt: new Date().toISOString(), bots: BOTS };
    db.osuBindings = {};
    db.messages = [];
    db.decisions = [];
    db.commandLogs = [];
    db.groups = [{
      groupId: 'test-group', name: '测试群', enabled: true,
      mode: 'mention', maxPerHour: 50, cooldownSec: 0,
    }];
  });
}

async function send(text, reply, tool) {
  setupFixture();
  const userId = 'unbound-user';
  requests.length = 0;
  answer = reply;
  planned = tool;
  return processIncoming({
    source: 'gui', type: 'group',
    messageId: 'nb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    groupId: 'test-group', userId, nickname: 'Tester',
    text: '[CQ:at,qq=' + botId + '] ' + text,
    atTargets: [botId], images: [], raw: {}
  }, async () => {});
}

try {
  const at = '[CQ:at,qq=123]';
  const match = text => matchQuickCommand({ text, atTargets: ['123'] });
  assert.equal(match('查' + at)?.def.handler, 'at_profile');
  assert.equal(match('查 ' + at + '，mania')?.extraMode, 'mania');
  assert.equal(match('查 ' + at + ' 的 BP 类型'), null);
  assert.equal(match('查 ' + at + '，为什么分数这么低'), null);
  assert.equal(match('查 [CQ:at,qq=456]'), null);

  const { isKnownExternalBot } = await import('../server/bot/gate.ts');
  assert.equal(isKnownExternalBot({ userId: '12' }, { botRegistry: { bots: [{ qq: '12' }] } }), true);
  assert.equal(isKnownExternalBot({ userId: '12' }, { externalBotQqs: '1，12,23' }), true);
  assert.equal(isKnownExternalBot({ userId: '2' }, { externalBotQqs: '12' }), false);

  for (const mode of ['model_first', 'legacy']) {
    process.env.PIPPI_AGENT_RUNTIME_MODE = mode;
    for (const text of [
      '帮我把“查我的 BP1”翻译成英文',
      '用猫猫查最近成绩，这句话读起来顺吗？',
      '我想给猫起名叫 LazyBot，你觉得呢？',
      '请翻译“推几张图给我”，别真的去查',
    ]) {
      const result = await send(text, '我会这样说。');
      assert.equal(result.text, answer, text);
      assert.equal(requests.length, 1, text);
      const names = requests[0].tools.map(t => t.function.name);
      assert.ok(!names.includes('query_external_bot'));
      assert.ok(names.includes(mode === 'legacy' ? 'query_osu' : 'osu_get_recent_score'));
      assert.ok(names.includes(mode === 'legacy' ? 'query_osu' : 'osu_analyze_best_score_types'));
    }

    const translated = await send('原句是“推荐谱面 BID 123”，把它翻译成英文。', 'Recommend the map with BID 123.');
    assert.equal(translated.text, answer);
    assert.equal(requests.length, 1, 'a BID in the final translation cannot force a recommendation');
    const quoted = await send('把“你刚才 @ 的是别人”原样重复一次。', '你刚才 @ 的是别人');
    assert.equal(quoted.text, answer);
    assert.equal(requests.length, 1, 'an ordinary quotation cannot trigger a rewrite');

    const call = mode === 'legacy'
      ? { name: 'query_osu', arguments: JSON.stringify({ capability: 'bp', bp_rank: 3 }) }
      : { name: 'osu_get_best_score', arguments: JSON.stringify({ bp_rank: 3 }) };
    const lookup = await send('上次看的下一条也帮我看一下', '还没绑定，暂时查不到。', call);
    assert.equal(lookup.text, answer);
    assert.equal(requests.length, 2);
    assert.ok(requests[1].messages.some(m => m.role === 'tool' && m.tool_call_id === 'chosen' && m.content.includes('用户名')));

    await send('再试试', '这里没有可用的转发接口。', { name: 'query_external_bot', arguments: '{}' });
    const denied = requests[1].messages.find(m => m.role === 'tool');
    assert.ok(denied.content.includes('未开放') || denied.content.includes('tool_not_exposed'));
  }
  console.log('PASS model-selected lookups, ordinary mentions, unavailable tools and explicit shortcuts');
} finally {
  llmServer.closeAllConnections();
  llmServer.close();
  assert.ok(verifyProductionDbUnchanged(prodBefore));
  cleanupTestDir(testDataDir);
}
