import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { createTestDataDir, assertNotProduction } from './test-isolation.mjs';

const dataDir = createTestDataDir('wuxin-pippi-draw');
assertNotProduction(dataDir);
process.env.PIPPI_DRAW_OUTPUT_DIR = path.join(dataDir, 'test-output');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPioAAAAASUVORK5CYII=', 'base64');
const selfRef = await fs.readFile(new URL('../server/assets/pippi-draw-reference.png', import.meta.url));
const selfRefHash = createHash('sha256').update(selfRef).digest('hex');
const fixturePrompt = '画一只骑车的鹈鹕，横版构图，保留脚踏车的完整轮廓。';
const upstreamErrorText = 'DRAW_TEST_PROVIDER_ERROR_SHOULD_NOT_BE_IN_TRACE';
const calls = { chat: [], images: [], qq: [], media: [], avatars: [] };
const portrait = await sharp({create:{width:48,height:48,channels:3,background:'#5bcee1'}}).png().toBuffer();
const portraitHash = createHash('sha256').update(portrait).digest('hex');
const portraitData = portrait.toString('base64');
const nativeFetch = globalThis.fetch;
let plan;
let modelReply;
let firstCall;
const drawAcknowledgement = '我先把这张排上，出图再来回你。';
const drawStatusReply = '这次的画图请求没完成，我没有换个版本继续画。';
let delayedGeneration;
let imageResponseStatus = 200;
let nextMessage = 6000;
let quoteResult;
const waitFor = async condition => {
  for (let n = 0; n < 200 && !condition(); n++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(condition(), 'condition did not settle');
};
const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

// Completely offline. A mistaken new outbound route is an assertion error,
// not an accidental production API charge or QQ message.
globalThis.fetch = async (input, init) => {
  const address = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (address.origin === 'https://q1.qlogo.cn' || address.origin === 'https://p.qlogo.cn') {
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    calls.avatars.push(address);
    return new Response(portrait, { headers: { 'content-type': 'image/png' } });
  }
  const openAiChat = address.origin === 'https://api.openai.com' && ['/v1/responses', '/v1/chat/completions'].includes(address.pathname);
  const deepSeekChat = address.origin === 'https://api.deepseek.com' && ['/chat/completions', '/v1/chat/completions'].includes(address.pathname);
  if (openAiChat || deepSeekChat) {
    const request = JSON.parse(init.body);
    calls.chat.push(request);
    const { model } = request;
    const status = JSON.stringify(request).includes('【Pippi 状态回复】');
    const tool = status ? undefined : firstCall && calls.chat.length === 1 ? firstCall :
      plan === undefined ? undefined : {
        id: 'draw-call', name: 'Draw', arguments: JSON.stringify(plan), type: 'function',
      };
    const publicText = tool ? '' : status ? drawStatusReply : modelReply || '可以做成白底，不过原配色也不错。';
    if (request.stream) {
      const chunk = { id: 'stream-fixture', model,
        choices: [{ index: 0, delta: { content: publicText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } };
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    if (address.pathname.endsWith('/responses')) {
      return json({ id: 'response-fixture', status: 'completed', model,
        output: tool ? [tool].flat().map(t=>({ type: 'function_call', call_id: t.id, name: t.name, arguments: t.arguments, status: 'completed' })) :
          [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: publicText }] }],
        usage: { input_tokens: 100, output_tokens: 30, total_tokens: 130 } });
    }
    return json({ id: 'completion-fixture', model,
      choices: [{ message: { role: 'assistant', content: publicText,
        ...(tool ? { tool_calls: [{ id: tool.id, type: 'function', function: { name: tool.name, arguments: tool.arguments } }] } : {}) },
        finish_reason: tool ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 } });
  }
  if (address.origin === 'https://api.openai.com' && address.pathname.startsWith('/v1/images/')) {
    const { body } = init;
    const imageParts = body instanceof FormData
      ? await Promise.all(body.getAll('image[]').map(async f => createHash('sha256').update(Buffer.from(await f.arrayBuffer())).digest('hex')))
      : [];
    calls.images.push({ path: address.pathname, args: body instanceof FormData ? { model: body.get('model'), prompt: body.get('prompt'), n: body.get('n') } : JSON.parse(body),
      parts: imageParts, auth: new Headers(init.headers).get('authorization') });
    if (typeof delayedGeneration === 'function') await delayedGeneration(init.signal);
    else if (delayedGeneration) await delayedGeneration;
    return imageResponseStatus === 200
      ? json({ data: [{ b64_json: png.toString('base64') }], usage: { input_tokens: 11, output_tokens: 23 } })
      : json({ error: { message: upstreamErrorText } }, imageResponseStatus);
  }
  if (address.origin === 'http://127.0.0.1:29012') {
    const data = JSON.parse(init.body);
    if (address.pathname === '/get_msg') return json({ status: 'ok', retcode: 0, data: quoteResult });
    if (address.pathname === '/get_group_member_list') return json({ status: 'ok', retcode: 0, data: [
      {group_id: GROUP_ON,user_id:9981,card:'同名',nickname:'画师甲'}, {group_id: GROUP_ON,user_id:9982,card:'同名',nickname:'画师乙'},
    ] });
    if (address.pathname === '/get_group_member_info') return json({ status: 'ok', retcode: 0, data: {
      nickname: 'pippi', group_id: data.group_id, user_id: data.user_id === 9983 ? 0 : data.user_id,
    } });
    assert.equal(address.pathname, '/send_group_msg');
    calls.qq.push(data);
    return json({ status: 'ok', retcode: 0, data: { message_id: ++nextMessage } });
  }
  if (address.origin === 'https://gchat.qpic.cn') {
    calls.media.push(address.pathname);
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  }
  assert.fail('unexpected network target: ' + address.origin);
};

process.env.PIPPI_DRAW_OPENAI_API_KEY = 'draw-test-key';
const { ensureStore, updateDb, readDb } = await import('../server/store.ts');
const { handleOneBotEvent } = await import('../server/onebot.ts');
const { processIncoming } = await import('../server/bot.ts');
const { waitForBackgroundTasks } = await import('../server/backgroundTasks.ts');
const { listRequestTraces } = await import('../server/requestTrace.ts');
const { buildPippiDrawCapability, isAllowedDrawAttachmentUrl, reservePippiDraw } = await import('../server/bot/pippiDraw.ts');
const { extractImageInputs } = await import('../server/bot/cleaning.ts');
const { listPromptCalls } = await import('../server/promptStudio.ts');
const { avatarSession, AVATAR_TOOL } = await import('../server/bot/qqAvatar.ts');
const { inspectCapabilities } = await import('../server/bot/introspection.ts');
const QQ = 900000019;
const REQUESTER = 900000018;
const GROUP_ON = 1201;
const GROUP_OFF = 1202;
const base = (groupId, extra = {}) => ({ groupId: String(groupId), name: 'fixture', mode: 'mention', enabled: true,
  randomImageEnabled: false, maxPerHour: 200, cooldownSec: 0, ...extra });
ensureStore();
updateDb(db => {
  Object.assign(db.settings, {
    selfQq: String(QQ), ownerQq: String(REQUESTER), botNames: 'pippi', globalPaused: false,
    llmProvider: 'openai-compatible', apiBaseUrl: 'https://api.openai.com/v1', apiKey: 'chat-test-key',
    model: 'gpt-6-luna', oneBotHttpUrl: 'http://127.0.0.1:29012',
    visionMode: 'off', thinkingNoticeMode: 'off', osuSearchEnabled: false, profileEnabled: false,
    tokenSavingMode: false, socialV2Enabled: true, pippiFastReplies: true, presenceEnabled: false,
  });
  db.settings.botRegistry = [];
  db.groups = [base(GROUP_ON, { pippiDrawEnabled: true }), base(GROUP_OFF)];
});
const setGroup = enabled => updateDb(db => { db.groups[0].pippiDrawEnabled = enabled; });
const emit = (id, group, text, extra = [], mentionBot = true) => handleOneBotEvent({
  post_type: 'message', message_type: 'group', self_id: QQ,
  message_id: id, group_id: group, user_id: REQUESTER, sender: { nickname: 'fixture-user', role: 'member' },
  message: [...(mentionBot ? [{ type: 'at', data: { qq: String(QQ) } }] : []), { type: 'text', data: { text } }, ...extra],
});
const img = url => ({ type: 'image', data: { url } });
const quoted = id => ({ type: 'reply', data: { id: String(id) } });
const reset = (next) => {
  plan = next === undefined ? undefined : { acknowledgement: drawAcknowledgement, ...next };
  modelReply = undefined;
  firstCall = undefined;
  delayedGeneration = undefined;
  quoteResult = undefined;
  imageResponseStatus = 200;
  for (const log of Object.values(calls)) log.length = 0;
};

after(async () => {
  await waitForBackgroundTasks(5000);
  globalThis.fetch = nativeFetch;
});

test('only enabled group exposes the extra system prompt and Draw, discussion uses no image request', async () => {
  reset(undefined);
  assert.notEqual(readDb().groups.find(g => g.groupId === String(GROUP_OFF)).pippiDrawEnabled, true);
  updateDb(db => { db.settings.socialV2Enabled = false; });
  await emit(1001, GROUP_OFF, '这张画成白底会不会更好？');
  assert.equal(calls.chat.length, 1);
  assert.ok(!JSON.stringify(calls.chat[0]).includes('【Pippi 生图｜当前群已开启】'));
  assert.ok(!calls.chat[0].tools?.some(t => (t?.name || t?.function?.name) === 'Draw'));
  assert.equal(calls.images.length, 0);
  reset(undefined);
  await emit(1002, GROUP_ON, '这张画成白底会不会更好？');
  assert.equal(calls.chat.length, 1);
  assert.match(JSON.stringify(calls.chat[0]), /【Pippi 生图｜当前群已开启】/);
  assert.ok(calls.chat[0].tools.some(t => (t?.name || t?.function?.name) === 'Draw'));
  assert.equal(calls.images.length, 0);
  updateDb(db => { db.settings.socialV2Enabled = true; });
});

test('OneBot keeps drawing available for requests that also mention maps, BP or another bot', async () => {
  for (const [id, text] of [
    [1071, '给我来张图，画一只在睡觉的猫'],
    [1072, '画一张我的 BP1 拟人图'],
    [1073, '画一只叫 Kanon 的猫'],
  ]) {
    reset({ prompt: text });
    const result = await emit(id, GROUP_ON, text);
    assert.equal(result.result.replied, true);
    await waitFor(() => calls.qq.length === 2);
    await waitForBackgroundTasks(5000);
    assert.equal(calls.chat.length, 1, 'no classifier or forced second tool loop');
    assert.ok(calls.chat[0].tools.some(t => (t.name || t.function?.name) === 'Draw'));
    assert.equal(calls.images.length, 1);
    assert.equal(calls.images[0].args.prompt, text);
  }
});

test('a quoted BP example can be translated directly even when drawing is enabled', async () => {
  reset();
  modelReply = 'Look up my top play.';
  await emit(1074, GROUP_ON, '帮我把“查我的 BP1”翻译成英文');
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.images.length, 0);
  assert.ok(calls.chat[0].tools.some(t => (t.name || t.function?.name) === 'Draw'));
  assert.ok(calls.qq[0].message.endsWith(modelReply));
});

test('a follow-up image is fetched only when the model asks, and stays out of QQ delivery', async () => {
  const { visionMode, memoryEnabled, socialV2Enabled, tokenSavingMode } = readDb().settings;
  try {
    updateDb(db => Object.assign(db.settings, { visionMode: 'on', memoryEnabled: false, socialV2Enabled: false }));
    reset();
    await emit(1075, GROUP_ON, '先发张图', [img('https://gchat.qpic.cn/earlier')]);
    await waitForBackgroundTasks(5000);
    reset();
    await emit(1076, GROUP_ON, '把“看看上面的图”翻成英文');
    assert.equal(calls.chat.length, 1);
    assert.deepEqual(calls.media, []);
    assert.ok(calls.chat[0].tools.some(t => (t.name || t.function?.name) === 'inspect_recent_image'));

    for (const saving of [false, true]) {
      updateDb(db => { db.settings.tokenSavingMode = saving; });
      reset();
      firstCall = { id: 'look-back', name: 'inspect_recent_image', arguments: '{}', type: 'function' };
      modelReply = '这张的背景很浅。';
      await emit(saving ? 1078 : 1077, GROUP_ON, '边缘是什么颜色？');
      assert.equal(calls.chat.length, 2);
      assert.deepEqual(calls.media, ['/earlier']);
      assert.ok(!JSON.stringify(calls.chat[0]).includes('data:image/'));
      assert.ok(JSON.stringify(calls.chat[1]).includes('data:image/'));
      assert.equal(calls.qq.length, 1);
      assert.ok(calls.qq[0].message.endsWith(modelReply));
      assert.ok(!calls.qq[0].message.includes('[CQ:image'));
      if (saving) {
        const names = calls.chat[0].tools.map(t => t.name || t.function?.name);
        assert.ok(!names.includes('osu_get_recent_score') && !names.includes('inspect_message'));
      }
    }
  } finally {
    updateDb(db => Object.assign(db.settings, { visionMode, memoryEnabled, socialV2Enabled, tokenSavingMode }));
  }
});

test('natural-language OneBot entry: one LLM call, default 2.6, message pipeline returns before image settles', async () => {
  reset({ prompt: '  ' + fixturePrompt + '\n' });
  let release;
  delayedGeneration = new Promise(resolve => { release = resolve; });
  try {
    const result = await emit(1010, GROUP_ON, '画一只骑车的鹈鹕');
    assert.equal(result.result.replied, true);
    assert.equal(calls.chat.length, 1, 'no separate rewriting, classifier or post-Draw synthesis');
    assert.equal(calls.qq.length, 1);
    assert.equal(calls.qq[0].message, '[CQ:reply,id=1010]' + drawAcknowledgement);
    await waitFor(() => calls.images.length === 1);
    assert.equal(calls.images[0].path, '/v1/images/generations');
    assert.equal(calls.images[0].args.model, 'gpt-image-2.6-sunburst');
    assert.equal(calls.images[0].auth, 'Bearer draw-test-key');
    const sentPrompt = calls.images[0].args.prompt;
    assert.equal(sentPrompt, fixturePrompt);
    const traces = listRequestTraces();
    const promptCalls = listPromptCalls();
    const trace = traces.find(entry => entry.messageId === '1010');
    const plannedDraw = trace?.events.find(entry => entry.name === 'model_call_completed')
      ?.data?.response?.toolCalls.find(call => call.name === 'Draw');
    const executedDraw = trace?.events.find(entry => entry.name === 'tool_call_started' && entry.data?.toolName === 'Draw');
    const snapshot = promptCalls.find(call => call.requestId === trace?.id && call.response?.toolCalls.includes('"Draw"'));
    const snapshotDraw = JSON.parse(snapshot?.response?.toolCalls || '[]').find(call => call.name === 'Draw');
    assert.deepEqual(plannedDraw?.arguments, { prompt: sentPrompt });
    assert.deepEqual(executedDraw?.data?.arguments, { prompt: sentPrompt });
    assert.deepEqual(snapshotDraw?.arguments, { prompt: sentPrompt });
    const traceJson = JSON.stringify({ traces, prompts: promptCalls });
    assert.ok(!traceJson.includes('draw-test-key'));
  } finally { release(); }
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.equal(calls.qq.length, 2);
  assert.match(calls.qq[1].message, /^\[CQ:reply,id=1010\]gpt-image-2\.6-sunburst/);
  const produced = extractImageInputs(calls.qq[1].message)[0];
  const location = fileURLToPath(produced.file || produced.url);
  assert.equal(path.dirname(location), process.env.PIPPI_DRAW_OUTPUT_DIR);
  assert.deepEqual(await fs.readFile(location), png);
  await emit(1010, GROUP_ON, '重复推送同一条');
  assert.equal(calls.images.length, 1);
});

test('DeepSeek passes draw availability as a fact and leaves the response to the model', async () => {
  const { llmProvider, apiBaseUrl, apiKey, model, socialV2Enabled, pippiProgressReplies } = readDb().settings;
  try {
    for (const [id, provider, endpoint, request, authoredReply] of [
      [1090, 'deepseek', 'https://api.deepseek.com', '画只猫给我', '我这会儿用的是 DeepSeek，今天画不了猫啦。'],
      [1091, 'openai-compatible', 'https://api.deepseek.com/v1', '把这张图改成白底', '这回接的是 DeepSeek，图我没法直接改。'],
    ]) {
      updateDb(db => Object.assign(db.settings, {
        llmProvider: provider, apiBaseUrl: endpoint, deepseekApiBaseUrl: endpoint,
        apiKey: 'chat-test-key', deepseekApiKey: 'chat-test-key', model: 'deepseek-chat',
        socialV2Enabled: false, pippiProgressReplies: false,
      }));
      reset(undefined);
      modelReply = authoredReply;
      await emit(id, GROUP_ON, request, id === 1091 ? [img('https://gchat.qpic.cn/example')] : []);
      assert.equal(calls.chat.length, 1);
      assert.ok(JSON.stringify(calls.chat[0]).includes('当前使用 DeepSeek 对话通道'));
      assert.ok(JSON.stringify(calls.chat[0]).includes('本轮没有生图任务排队'));
      assert.ok(!calls.chat[0].tools?.some(tool => tool.function?.name === 'Draw'));
      assert.equal(calls.qq.length, 1);
      assert.ok(calls.qq[0].message.endsWith(authoredReply));
      assert.equal(calls.images.length, 0);
      assert.equal(calls.media.length, 0);
    }
    reset(undefined);
    modelReply = '浅灰做底也会很好看。';
    await emit(1092, GROUP_ON, '这张换白底好看吗？');
    assert.ok(calls.qq[0].message.endsWith(modelReply));
    assert.equal(calls.images.length, 0);

    reset(undefined);
    modelReply = '我这会儿只能跟你聊画法，出图得换个通道。';
    const preview = await processIncoming({ source: 'gui', type: 'group', groupId: String(GROUP_ON), userId: 'preview-fixture',
      messageId: 'preview-deepseek', nickname: 'fixture', text: 'pippi，现在能画图吗？', atTargets: [], images: [], raw: {} });
    assert.equal(preview.text, modelReply);
    assert.equal(calls.chat.length, 1);
    assert.ok(JSON.stringify(calls.chat[0]).includes('当前使用 DeepSeek 对话通道'));
    assert.equal(calls.qq.length, 0);
  } finally {
    updateDb(db => Object.assign(db.settings, { llmProvider, apiBaseUrl, apiKey, model, socialV2Enabled, pippiProgressReplies }));
  }
});

test('a Draw call from an actual DeepSeek fallback cannot enqueue work', () => {
  const db = readDb();
  const event = { type: 'group', source: 'onebot', groupId: GROUP_ON, userId: REQUESTER, messageId: '1093', socialDirect: true };
  assert.ok(buildPippiDrawCapability(db, event)?.tool);
  const outcome = reservePippiDraw(db, event, { id: 'fallback-call', type: 'function',
    function: { name: 'Draw', arguments: JSON.stringify({ prompt: fixturePrompt }) },
  }, true, async () => assert.fail('a blocked draw may not send'), 'deepseek');
  assert.equal(outcome.result.error, 'draw_deepseek_unavailable');
  assert.equal(outcome.reservation, undefined);
});

const avatarCall = (targets, extra = {}) => ({
  id: 'avatar-call', name: AVATAR_TOOL, arguments: JSON.stringify({ targets, ...extra }), type: 'function',
});
const avatarEvent = () => ({
  source:'onebot', type:'group', groupId:String(GROUP_ON), messageId:'1100', userId:String(REQUESTER),
  raw:{ self_id:QQ }, socialDirect:true, text:'看看画师甲和同名', atTargets:[String(QQ), '9981', '9983', 'all'],
  replyMessageId:'1000', quotedMessage:{verified:true, messageId:'1000', scope:'group:' + GROUP_ON,
    accountId:String(QQ), userId:'9982'},
});

test('avatars are silent and private to the inspecting turn, the next request sees the original before Draw', async () => {
  const previous = { ...readDb().settings };
  try {
    for (const saving of [false, true]) {
      updateDb(db => Object.assign(db.settings, {visionMode:'on', socialV2Enabled:false, tokenSavingMode:saving}));
      reset({ prompt:'给头像戴一顶帽子', targets:['avatar:1'] });
      firstCall = avatarCall(['sender']);
      await emit(saving ? 1101 : 1102, GROUP_ON, '给我头像戴一顶帽子');
      assert.equal((await waitForBackgroundTasks(5000)).drained, true);
      assert.equal(calls.avatars.length,1);
      assert.equal(calls.avatars[0].searchParams.get('nk'),String(REQUESTER));
      assert.equal(calls.avatars[0].searchParams.get('s'),'0');
      assert.equal(calls.chat.length,2);
      const first=JSON.stringify(calls.chat[0]), second=JSON.stringify(calls.chat[1]);
      assert.ok(!first.includes(portraitData) && !first.includes('avatar:1'));
      assert.ok(second.includes(portraitData) && second.includes('avatar:1（sender）'));
      assert.ok(!second.includes('qlogo.cn'));
      const draw=calls.chat[1].tools.map(t=>t.function||t).find(t=>t.name==='Draw');
      assert.ok(draw.parameters.properties.targets.items.enum.includes('avatar:1'));
      assert.equal(calls.images.length,1);
      assert.equal(calls.images[0].path,'/v1/images/edits');
      assert.deepEqual(calls.images[0].parts,[portraitHash]);
      assert.equal(calls.images[0].args.prompt,'给头像戴一顶帽子\n保持原画风。');
      assert.equal(calls.qq.length,2, 'only draw acknowledgement and finished image');
      assert.ok(!JSON.stringify(calls.qq).includes(portraitData));
    }
    reset();
    firstCall=avatarCall(['sender','self','group']);
    modelReply='三张都是青色的。';
    await emit(1103, GROUP_ON, '比较一下我的头像、你的头像和群头像');
    assert.equal(calls.avatars.length,3);
    assert.equal(calls.avatars[1].searchParams.get('nk'),String(QQ));
    assert.equal(calls.avatars[2].pathname,'/gh/'+GROUP_ON+'/'+GROUP_ON+'/0');
    assert.equal(calls.qq.length,1);
    assert.ok(!JSON.stringify(calls.qq).includes('[CQ:image'));
    const input=JSON.stringify(calls.chat[1]);
    assert.ok(['avatar:1（sender）','avatar:2（self）','avatar:3（group）'].every(label=>input.includes(label)));
    assert.equal(input.split(portraitData).length-1,3);
    reset();
    await emit(1104, GROUP_ON, '今天怎么样？');
    assert.equal(calls.avatars.length,0);
    assert.ok(!JSON.stringify(calls.chat).includes(portraitData));
  } finally {
    updateDb(db=>Object.assign(db.settings,{visionMode:previous.visionMode,socialV2Enabled:previous.socialV2Enabled,tokenSavingMode:previous.tokenSavingMode}));
  }
});

test('a Draw issued before inspection in the same response waits for a real vision round', async () => {
  const { visionMode, socialV2Enabled } = readDb().settings;
  updateDb(db=>Object.assign(db.settings,{visionMode:'on',socialV2Enabled:false}));
  try {
    reset({ prompt:'和 Pippi 合照', references:['avatar:1','pippi_self'] });
    firstCall = [
      {id:'too-soon',name:'Draw',type:'function',arguments:JSON.stringify({prompt:'blind draw'})},
      avatarCall(['sender']),
    ];
    await emit(1107,GROUP_ON,'用我的头像画一张和你的合照');
    await waitForBackgroundTasks(5000);
    assert.equal(calls.chat.length,2);
    assert.ok(JSON.stringify(calls.chat[1]).includes(portraitData));
    assert.equal(calls.images.length,1);
    assert.deepEqual(calls.images[0].parts,[portraitHash,selfRefHash]);
    assert.equal(calls.images[0].args.prompt,'和 Pippi 合照\n保持原画风。');
  } finally {updateDb(db=>Object.assign(db.settings,{visionMode,socialV2Enabled}));}
});

test('avatar send needs original request text and never stores the binary in history or diagnostics', async () => {
  const old=readDb().settings.socialV2Enabled;
  updateDb(db=>{db.settings.socialV2Enabled=false;});
  try {
    reset();
    firstCall=avatarCall(['sender'],{action:'send'});
    await emit(1105,GROUP_ON,'看看我的头像');
    assert.equal(calls.avatars.length,0);
    reset();
    firstCall=avatarCall(['sender'],{action:'send',sendRequest:'@你发我头像原图'});
    modelReply='给你。';
    await emit(1106,GROUP_ON,'发我头像原图');
    await waitForBackgroundTasks(4000);
    assert.equal(calls.avatars.length,1);
    assert.equal(calls.qq.length,1);
    assert.ok(calls.qq[0].message.includes('[CQ:image,file=base64://'+portraitData+']'));
    assert.ok(!JSON.stringify(calls.chat).includes(portraitData));
    for(const data of [listPromptCalls(),listRequestTraces(),readDb().messages]) {
      assert.ok(!JSON.stringify(data).includes(portraitData.slice(0,100)));
      assert.ok(!JSON.stringify(data).includes('q1.qlogo.cn'));
    }
  } finally {updateDb(db=>{db.settings.socialV2Enabled=old;});}
});

test('scoped lookup, exact nickname, blocked members, forged quotes and unobserved draw handles', async () => {
  reset();
  const db=structuredClone(readDb());
  db.settings.visionMode='on';
  const event=avatarEvent();
  const create=e=>avatarSession(db,e,true,()=>db);
  const run=(session,targets,extra={})=>session.execute({id:'probe',function:avatarCall(targets,extra)},0);
  const session=create(event);
  assert.equal((await run(session,['sender'],{action:'send',sendRequest:'发我的头像'})).ok,false);
  assert.equal(inspectCapabilities(db,event,{id:'feature.qq_avatar'}).items[0].state,'available');
  const first=await run(session,['mention:1','quoted']);
  assert.equal(first.ok,true);
  assert.deepEqual(calls.avatars.map(u=>u.searchParams.get('nk')),['9981','9982']);
  assert.equal(session.seen().length,0);
  session.confirmVision([]);
  assert.equal(session.seen().length,0);
  session.confirmVision(first.metadata.visionImages);
  assert.equal(session.seen().length,2);
  assert.equal((await run(session,['member:画师甲'])).ok,true);
  assert.equal(calls.avatars.length,2, 'same turn reuses the exact source');
  assert.equal((await run(session,['member:画师甲'],{refresh:true})).ok,true);
  assert.equal(calls.avatars.length,3);
  reset();
  for (const id of ['member:同名','member:9981','member:画师乙','mention:2','mention:3','9981','https://invalid/','file:///foo']) {
    assert.equal((await run(session,[id])).ok,false,id);
  }
  for (const override of [{verified:false},{accountId:'other'},{scope:'group:1202'},{messageId:'999'}]) {
    assert.equal((await run(create({...event,quotedMessage:{...event.quotedMessage,...override}}),['quoted'])).ok,false);
  }
  const privateSession=create({...event,type:'private',groupId:'private'});
  assert.equal((await run(privateSession,['group'])).ok,false);
  assert.equal((await run(privateSession,['mention:1'])).ok,false);
  assert.equal(create({...event,type:'private',userId:'9981'}),undefined);
  assert.equal(create({...event,accountId:'other'}),undefined);
  const draw=reservePippiDraw(db,event,{id:'bad-draw',function:{name:'Draw',arguments:JSON.stringify({prompt:'改图',targets:['avatar:1']})}},
    true,async()=>assert.fail('unseen avatar may not draw'));
  assert.equal(draw.result.error,'draw_avatar_unseen');
  assert.equal(draw.reservation,undefined);
  const omitted=reservePippiDraw(db,event,{id:'no-image',function:{name:'Draw',arguments:JSON.stringify({prompt:'照着头像画'})}},
    true,async()=>assert.fail('an inspected portrait cannot silently be replaced by text'),undefined,session.seen());
  assert.equal(omitted.result.error,'draw_avatar_missing');
  assert.equal(omitted.reservation,undefined);
  db.users.push({groupId:String(GROUP_ON),userId:'9981',policy:'blocked'});
  assert.equal(session.allowed(db),false);
  assert.equal((await run(create(event),['mention:1'])).ok,false);
  assert.equal((await run(create(event),['member:画师甲'])).ok,false);
  assert.equal(calls.avatars.length,0);
});

test('invalid avatar data, exhausted image slots, and permissions changed during download fail closed', async () => {
  const db=structuredClone(readDb());
  Object.assign(db.settings,{visionMode:'on',visionMaxImages:1});
  const event=avatarEvent();
  const session=avatarSession(db,event,true,()=>db);
  const read=(count=0)=>session.execute({id:'guard',function:avatarCall(['sender'])},count);
  const previous=globalThis.fetch;
  let requests=0;
  try {
    globalThis.fetch=async()=>{
      requests++;
      if(requests===1) return new Response('not an image',{headers:{'content-type':'image/jpeg'}});
      db.groups[0].enabled=false;
      return new Response(portrait,{headers:{'content-type':'image/png'}});
    };
    assert.equal((await read(1)).ok,false);
    assert.equal(requests,0);
    assert.equal((await read()).ok,false);
    assert.equal((await read()).ok,false);
    assert.equal(requests,2);
    assert.equal(session.offered().length,0);
    session.confirmVision([]);
    assert.equal(session.pending(),true);
    assert.equal(avatarSession(db,event,true,()=>db),undefined);
  } finally {globalThis.fetch=previous;}
});

test('self-portrait uses bundled exact 6820; reference-only requests go to edits', async () => {
  reset({ prompt: fixturePrompt, model: '2.5', references: ['pippi_self'] });
  await emit(1020, GROUP_ON, '画一个穿冬装的你自己，用2.5');
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.images.length, 1);
  assert.equal(calls.images[0].path, '/v1/images/edits');
  assert.equal(calls.images[0].args.model, 'gpt-image-2.5-sunburst');
  const sentPrompt = fixturePrompt + '\n保持原画风。';
  assert.equal(calls.images[0].args.prompt, sentPrompt);
  assert.deepEqual(calls.images[0].parts, [selfRefHash]);
  assert.equal(calls.media.length, 0);
  const trace = listRequestTraces().find(entry => entry.messageId === '1020');
  const ready = trace?.events.find(entry => entry.name === 'pippi_draw_prompt_ready');
  assert.equal(ready?.data?.prompt, sentPrompt);
  assert.equal(ready?.data?.referenceCount, 1);
});

test('explicit style takes priority and the default sentence is added at most once', async () => {
  const watercolor = '用水彩画一张 Pippi 弹吉他的图片。';
  reset({ prompt: watercolor, references: ['pippi_self'], preserveOriginalStyle: false });
  await emit(1021, GROUP_ON, '用水彩画一张你弹吉他的图片');
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.equal(calls.images[0].args.prompt, watercolor);

  const alreadyPreserved = '画一张 Pippi 弹吉他的图片。保持原画风。';
  reset({ prompt: alreadyPreserved, references: ['pippi_self'] });
  await emit(1022, GROUP_ON, '画个你弹吉他的图片，保持原画风');
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.equal(calls.images[0].args.prompt, alreadyPreserved);
});

test('a posted and separately quoted in-room image retain different target/reference roles', async () => {
  reset({ prompt: fixturePrompt, model: '2.0', targets: ['quoted:1'], references: ['current:1'] });
  quoteResult = { message_id: 9900, message_type: 'group', group_id: GROUP_ON, sender: { user_id: 100 },
    message: [img('https://gchat.qpic.cn/target')] };
  await emit(1030, GROUP_ON, '用2.0把引用的原图照这张配色改一下', [quoted(9900), img('https://gchat.qpic.cn/reference')]);
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.equal(calls.chat.length, 1);
  assert.equal(calls.images.length, 1);
  assert.equal(calls.images[0].args.model, 'gpt-image-2');
  assert.deepEqual(calls.media, ['/target', '/reference']);
  assert.equal(calls.images[0].parts.length, 2);
  assert.match(calls.qq[1].message, /^\[CQ:reply,id=1030\]/);
});

test('can edit the previous output by direct reply without reuploading it', async () => {
  reset({ prompt: fixturePrompt });
  await emit(1040, GROUP_ON, '画个图标');
  await waitForBackgroundTasks(4000);
  const producedMessageId = nextMessage;
  reset({ prompt: fixturePrompt, targets: ['quoted:1'] });
  await emit(1041, GROUP_ON, '这张改白底', [quoted(producedMessageId)]);
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.equal(calls.images.length, 1);
  assert.equal(calls.images[0].path, '/v1/images/edits');
  assert.equal(calls.images[0].args.prompt, fixturePrompt + '\n保持原画风。');
  assert.equal(calls.images[0].parts.length, 1);
  assert.equal(calls.media.length, 0);
  assert.match(calls.qq[1].message, /^\[CQ:reply,id=1041\]/);
});

test('unknown versions, unverified quotes, arbitrary local paths and non-CDN URLs cannot invoke provider', async () => {
  reset({ prompt: fixturePrompt, model: 'third-party-model' });
  await emit(1050, GROUP_ON, '用随便什么版本画');
  assert.equal(calls.images.length, 0);
  assert.ok(calls.qq[0].message.endsWith(drawStatusReply));
  reset({ prompt: fixturePrompt, targets: ['quoted:1'] });
  quoteResult = { message_id: 9901, message_type: 'group', group_id: GROUP_OFF, sender: { user_id: 100 },
    message: [img('https://gchat.qpic.cn/other-group')] };
  await emit(1051, GROUP_ON, '改引用图片', [quoted(9901)]);
  assert.equal(calls.images.length, 0);
  assert.equal(calls.media.length, 0);
  reset({ prompt: fixturePrompt, targets: ['current:1'] });
  await emit(1052, GROUP_ON, '改附件', [{ type: 'image', data: { file: path.join(dataDir, 'sensitive.png') } }]);
  await waitForBackgroundTasks(4000);
  assert.equal(calls.images.length, 0);
  assert.equal(calls.media.length, 0);
  assert.equal(isAllowedDrawAttachmentUrl('https://gchat.qpic.cn.evil.invalid/fake'), false);
  assert.equal(isAllowedDrawAttachmentUrl('https://gchat.qpic.cn:8443/image'), false);
  assert.equal(isAllowedDrawAttachmentUrl('http://gchat.qpic.cn/image'), false);
  assert.equal(isAllowedDrawAttachmentUrl('https://127.0.0.1/image'), false);
});

test('closing the switch after queue acknowledgement suppresses output on an already-running job', async () => {
  reset({ prompt: fixturePrompt });
  let release;
  delayedGeneration = new Promise(resolve => { release = resolve; });
  try {
    await emit(1060, GROUP_ON, '排一张');
    await waitFor(() => calls.images.length === 1);
    setGroup(false);
    assert.equal(buildPippiDrawCapability(readDb(), { type: 'group', source: 'onebot', groupId: GROUP_ON }), null);
    const forged = reservePippiDraw(readDb(), { type: 'group', source: 'onebot', groupId: GROUP_ON }, {
      id: 'forged', type: 'function', function: { name: 'Draw', arguments: JSON.stringify(plan) },
    }, true, async () => assert.fail('must not send'));
    assert.equal(forged.reservation, undefined);
    assert.equal(forged.result.error, 'draw_disabled');
  } finally { release(); }
  try {
    assert.equal((await waitForBackgroundTasks(4000)).drained, true);
    assert.equal(calls.qq.length, 1);
  } finally { setGroup(true); }
});

test('global LLM switch cancels running drawing, silences chat and preserves local shortcut commands', { timeout: 7000 }, async () => {
  reset({ prompt: fixturePrompt });
  const { promise: canceled, resolve: imageAborted } = Promise.withResolvers();
  delayedGeneration = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { imageAborted(); reject(signal.reason); }, { once: true });
  });
  try {
    await emit(1061, GROUP_ON, '排一张');
    await waitFor(() => calls.images.length === 1);
    updateDb(db => { db.settings.llmEnabled = false; });
    await canceled;
    await waitForBackgroundTasks(4000);
    assert.equal(calls.qq.length, 1, 'only the acknowledgement sent before disabling can be delivered');
    assert.equal(readDb().settings.globalPaused, false);
    assert.equal(readDb().groups[0].pippiDrawEnabled, true);
    const chatCount = calls.chat.length;
    await emit(1062, GROUP_ON, '你还在吗？');
    assert.equal(calls.chat.length, chatCount);
    assert.equal(calls.qq.length, 1);
    await emit(1063, GROUP_ON, '!ping', [], false);
    assert.equal(calls.qq.length, 2);
    assert.equal(calls.chat.length, chatCount);
  } finally {
    updateDb(db => { db.settings.llmEnabled = true; });
  }
});

test('unsupported model response is never retried or silently downgraded', async () => {
  reset({ prompt: fixturePrompt, model: '2.5-flare' });
  imageResponseStatus = 403;
  await emit(1070, GROUP_ON, '用2.5 Flare试试');
  assert.equal((await waitForBackgroundTasks(4000)).drained, true);
  assert.deepEqual(calls.images.map(x => x.args.model), ['gpt-image-2.5-flare']);
  assert.ok(calls.qq[1].message.endsWith(drawStatusReply));
  assert.ok(!JSON.stringify(listRequestTraces()).includes(upstreamErrorText));
});
