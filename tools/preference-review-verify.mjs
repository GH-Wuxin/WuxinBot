import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { assertNotProduction, cleanupTestDir, createTestDataDir } from './test-isolation.mjs';

const dir = createTestDataDir('wuxin-preference-review');
assertNotProduction(dir);
process.env.DATA_DIR = dir;
const { ensureStore, readDb, updateDb } = await import('../server/store.ts');
const { processIncoming } = await import('../server/bot.ts');
const { ownerNickHandler, ownerStyleHandler } = await import('../server/bot/owner/experience.ts');
const { buildPippiPrompt } = await import('../server/bot/persona.ts');
const { listPromptCalls } = await import('../server/promptStudio.ts');
const { waitForBackgroundTasks } = await import('../server/backgroundTasks.ts');
const nativeFetch = globalThis.fetch;
const requests = [];
let respond;
let sequence = 0;

ensureStore();
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url || input);
  assert.equal(url.hostname, '127.0.0.1');
  const body = JSON.parse(init.body);
  requests.push(body);
  const answer = await respond(body, init.signal);
  if (answer instanceof Response) return answer;
  return Response.json({
    id: 'fixture', model: 'fixture',
    choices: [{ index: 0, finish_reason: answer.finish || 'stop',
      message: { role: 'assistant', content: answer.text, ...answer.message } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
};
after(async () => {
  await waitForBackgroundTasks(4000);
  globalThis.fetch = nativeFetch;
  cleanupTestDir(dir);
});

function seed() {
  requests.length = 0;
  respond = () => ({ text: '{"approved":true}' });
  updateDb(db => {
    Object.assign(db.settings, {
      selfQq: '90002', ownerQq: '90001', llmEnabled: true, globalPaused: false,
      tokenSavingMode: false, memoryEnabled: false, presenceEnabled: false,
      socialV2Enabled: false, pippiProgressReplies: false, levelUpNotifyEnabled: false,
      thinkingNoticeMode: 'off', osuSearchEnabled: false, model: 'fixture',
      apiBaseUrl: 'http://127.0.0.1:29999/v1', llmProvider: 'openai-compatible', apiKey: 'fixture-key',
      personaPromptSections: {}, personaModulePrompts: {}, personalityPrompt: '',
    });
    db.groups = ['81001', '81002'].map(groupId => ({
      groupId, enabled: true, mode: 'mention', cooldownSec: 0, maxPerHour: 500, randomImageEnabled: false,
    }));
    db.users = db.groups.map(g => ({
      userId: '71001', groupId: g.groupId, policy: 'normal', customName: '原称呼', customStyle: '原风格',
    }));
    db.experience = { '71001': { xp: 400, level: 4, dailyXp: 0, activeDays: 1 } };
    db.messages = [];
    db.decisions = [];
  });
}
const event = text => ({
  source: 'onebot', type: 'group', groupId: '81001', userId: '71001', nickname: 'fixture',
  messageId: String(++sequence), atTargets: [], images: [], text,
});
const current = (groupId = '81001') => readDb().users.find(u => u.groupId === groupId && u.userId === '71001');
async function send(text) {
  const sent = [];
  const e = event(text);
  if (text.includes('[CQ:at,qq=90002]')) e.atTargets = ['90002'];
  await processIncoming(e, async (_e, content) => {
    sent.push(content);
    return { outcome: 'confirmed_success', messageId: 'reply-' + e.messageId };
  });
  return sent.join('\n');
}

test('nick and style submit the entire candidate as data, including previously blocked words', async () => {
  seed();
  await send('/w nick 别忘记叫我小雨');
  await send('/w style 切换到轻松一点的语气');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(req => JSON.parse(req.messages.at(-1).content)), [
    {field: '称呼', value: '别忘记叫我小雨'},
    {field: '交互风格', value: '切换到轻松一点的语气'},
  ]);
  assert.ok(requests.every(req => req.messages[0].role === 'system' && req.response_format.type === 'json_object' && !req.tools?.length));
  assert.equal(current().customName, '别忘记叫我小雨');
  assert.equal(current().customStyle, '切换到轻松一点的语气');
  assert.equal(current('81002').customStyle, '原风格');
  assert.ok(!JSON.stringify(listPromptCalls()).includes('切换到轻松一点的语气'));
});

test('only an unambiguous, completed approval takes effect; failures leave the old values intact', async () => {
  seed();
  const answers = [
    { text: '{"approved":false}' }, { text: 'OK，实际不通过' }, { text: '' },
    { text: '{"approved":"true"}' }, { text: '{"approved":true,"other":"拒绝"}' },
    { text: '{"approved":true}', finish: 'length' },
    { text: '{"approved":true}', message: { refusal: 'refused' } },
    { text: '{"approved":true}', message: { tool_calls: [{ id: 'unexpected' }] } },
    Response.json({error:{message:'PRIVATE_ERROR'}}, {status:503}),
  ];
  for (const [index, answer] of answers.entries()) {
    respond = () => answer;
    const message = await send('/w style 待审内容' + index);
    assert.ok(message.includes('保留'), message);
    assert.ok(!message.includes('PRIVATE_ERROR'));
    assert.equal(current().customStyle, '原风格');
  }
  respond = () => { throw new Error('timeout'); };
  await send('/w nick 测试超时');
  assert.equal(current().customName, '原称呼');
  updateDb(db => { db.settings.llmEnabled = false; });
  const before = requests.length;
  assert.ok((await send('/w style 这条不应保存')).includes('重新提交'));
  assert.equal(current().customStyle, '原风格');
  await send('/w nick clear');
  assert.equal(current().customName, '');
  updateDb(db => { db.settings.llmEnabled = true; });
  assert.equal(current().customStyle, '原风格');
  assert.equal(requests.length, before);
});

test('disabling the model during review prevents the late approval taking effect', async () => {
  seed();
  respond = () => {
    updateDb(db => { db.settings.llmEnabled = false; });
    return { text: '{"approved":true}' };
  };
  await send('/w style 审核中途关闭');
  assert.equal(requests.length, 1);
  updateDb(db => { db.settings.llmEnabled = true; });
  assert.equal(current().customStyle, '原风格');
});

test('permission, length and QQ control checks still run before moderation', async () => {
  seed();
  const ctx = { commandDb: readDb(), event: event(''), permissions: {isAdmin:false,isOwner:false} };
  await ownerNickHandler({...ctx, commandArgs:'x'.repeat(21)});
  await ownerStyleHandler({...ctx, commandArgs:'[CQ:image,file=x]'});
  await ownerStyleHandler({...ctx, commandArgs:'[CQ:at,qq=71002] 修改别人'});
  await ownerNickHandler({...ctx, event:{...ctx.event,userId:'71002'}, commandArgs:'等级不足'});
  assert.equal(requests.length, 0);
  assert.equal(current().customName, '原称呼');
  assert.equal(current().customStyle, '原风格');
});

test('clearing or replacing a setting supersedes an older approval still in flight', async () => {
  for (const next of ['clear', '新称呼']) {
    seed();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    respond = async (body, signal) => {
      if (JSON.parse(body.messages.at(-1).content).value === '较早的申请') {
        started.resolve(signal);
        await release.promise;
      }
      return { text:'{"approved":true}' };
    };
    const submit = commandArgs => ownerNickHandler({
      commandDb: readDb(), event: event(''), permissions: {isAdmin:false,isOwner:false}, commandArgs,
    });
    const earlier = submit('较早的申请');
    const signal = await started.promise;
    try {
      assert.equal(current().customName, '原称呼');
      await submit(next);
      assert.equal(signal.aborted, true);
    } finally { release.resolve(); }
    await earlier;
    assert.equal(current().customName, next === 'clear' ? '' : next);
  }
});

test('a burst of obsolete edits cannot crowd out the latest request or cancel other groups and fields', async () => {
  seed();
  const groups = Array.from({ length: 10 }, (_, i) => String(82000 + i));
  updateDb(db => {
    db.groups = groups.map(groupId => ({ ...db.groups[0], groupId }));
    db.users = groups.map(groupId => ({ ...db.users[0], groupId }));
  });
  respond = body => ({
    text: JSON.stringify({ approved: JSON.parse(body.messages.at(-1).content).value !== '拒绝这条' }),
  });
  const pending = [];
  for (let round = 0; round < 5; round++) {
    for (const [index, groupId] of groups.entries()) {
      const ctx = {
        commandDb: readDb(), event: { ...event(''), groupId },
        permissions: { isAdmin: true, isOwner: false },
      };
      pending.push(ownerNickHandler({ ...ctx, commandArgs: groupId + '-' + round }));
      const last = index % 2 ? 'clear' : '拒绝这条';
      pending.push(ownerStyleHandler({ ...ctx, commandArgs: round === 4 ? last : '较早的偏好' }));
    }
  }
  await Promise.all(pending);
  for (const [index, groupId] of groups.entries()) {
    assert.equal(current(groupId).customName, groupId + '-4');
    assert.equal(current(groupId).customStyle, index % 2 ? '' : '原风格');
  }
  assert.equal(requests.length, 15, 'only the final non-clear submissions need a model call');
});

test('global prompt changes from QQ cannot overwrite or append to the Desktop supplement', async () => {
  seed();
  const before=readDb().settings.personalityPrompt;
  const first = '第一行  保留空格\n\n  第二行 query_osu';
  const extra = '看不到图片时\n  先问清楚。';
  for (const command of ['/w prompt set ' + first, '/wuxin prompt add\n' + extra]) {
    const e = { ...event(command), userId: '90001' };
    await processIncoming(e, async () => ({ outcome: 'confirmed_success', messageId: 'edit-' + e.messageId }));
  }
  assert.equal(readDb().settings.personalityPrompt, before);
});

test('wire prompts preserve the authored supplement in both modes, with or without vision', async () => {
  seed();
  const supplement = '  原文第一行\n\n即使看不到图片，也要保留这句。\n引用 query_osu capability=recommend 和 pp_calc。  ';
  const core = '自定义核心\n【不同场景下的表现】\n保留 query_osu 例句。';
  const moduleText = '  自定义模块\n看不到图片时也保留 query_osu。  ';
  assert.ok(buildPippiPrompt({ scene:'activity', promptSections:{coreIdentity:core} }).includes(core));
  for (const saving of [false,true]) for (const visionMode of ['on','off']) {
    updateDb(db => Object.assign(db.settings, {
      visionMode, tokenSavingMode:saving, personalityPrompt:supplement, personaPromptSections:{sceneCasual:core,sharedVoice:'共用语气原文 query_osu'},
      personaModulePrompts: { conversation: moduleText, agent_tools: moduleText, conversation_saving: moduleText },
    }));
    respond = () => ({text:'收到。'});
    requests.length = 0;
    await send('[CQ:at,qq=90002] 你好');
    assert.equal(requests.length, 1);
    const system = requests[0].messages[0].content;
    assert.equal(system.split(supplement).length - 1, 1);
    assert.equal(system.split(moduleText).length - 1, 1,
      JSON.stringify({ saving, visionMode, tail: system.slice(-100) }));
    assert.equal(system.includes(core), !saving, 'saving has its own scene and shares the global supplement');
    assert.equal(system.split('共用语气原文 query_osu').length-1,1,'both modes preserve the exact voice once');
    assert.ok(!system.includes('query_osu capability=recommend 获取真实候选'));
    assert.ok(system.includes(visionMode === 'on' ? '本轮没有直接附图' : '当前模型仅能读文字'));
  }
});
