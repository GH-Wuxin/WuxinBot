import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sanityDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuxin-sanity-'));
process.env.DATA_DIR = sanityDataDir;
const sanityOwnerQq = '10000001';
const sanityBotQq = '10000002';
const sanityNormalUserQq = '10000003';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function event(overrides) {
  return {
    source: 'sanity',
    type: 'group',
    messageId: `sanity-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    groupId: '990001',
    userId: sanityOwnerQq,
    nickname: 'SanityOwner',
    text: '',
    atTargets: [],
    raw: {},
    ...overrides
  };
}

async function main() {
  const { ensureStore, publicDb, readDb, writeDb } = await import('../server/store.ts');
  const { decideReply, processIncoming } = await import('../server/bot.ts');
  const { mentionsBot, normalizeMessage } = await import('../server/bot/cleaning.ts');
  ensureStore();

  const original = structuredClone(readDb());
  const sent = [];
  const sendMessage = async (_event, text) => {
    sent.push(String(text || ''));
  };

  try {
    const db = structuredClone(original);
    db.settings.ownerQq = sanityOwnerQq;
    db.settings.selfQq = sanityBotQq;
    db.settings.externalBotQqs = '10000009';
    db.settings.botNames = db.settings.botNames || 'Wuxin,小深,机器人,bot';
    db.settings.globalPaused = false;
    db.settings.onlyMentionMode = false;
    db.settings.llmProvider = 'deepseek';
    db.settings.apiBaseUrl = 'https://api.deepseek.com';
    // Exercise the visual-limitation path with a text-only model.
    db.settings.model = 'deepseek-chat';
    db.settings.apiKey = 'sanity-secret';
    db.settings.deepseekApiKey = 'sanity-secret';
    db.settings.deepseekApiBaseUrl = 'https://api.deepseek.com';
    db.settings.visionMode = 'auto';
    db.groups = [
      ...(db.groups || []).filter((group) => !['990001', '990002', '990003'].includes(String(group.groupId))),
      {
        groupId: '990001',
        name: 'Sanity Group',
        enabled: true,
        mode: 'mention',
        maxPerHour: 20,
        cooldownSec: 30,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }
    ];
    db.commandLogs = [];
    db.configSnapshots = [{
      at: new Date().toISOString(),
      settings: { apiKey: 'sanity-secret', oneBotAccessToken: 'sanity-token', adminPassword: 'sanity-password' }
    }];
    writeDb(db);

    const browserState = publicDb(readDb());
    assert(!('configSnapshots' in browserState), 'public state must not expose config snapshots');
    assert(browserState.settings.apiKey === '已填写', 'public state should mask the API key');

    assert(!mentionsBot('这bot疯了', db.settings), 'generic bot alias should not match inside a sentence');
    assert(mentionsBot('bot 在吗', db.settings), 'generic bot alias should still match at word boundary');
    assert(
      normalizeMessage('/w skill &#91;TST&#93;Alpha') === '/w skill [TST]Alpha',
      'raw_message should decode CQ-escaped brackets in osu! usernames'
    );
    assert(
      normalizeMessage([{ type: 'text', data: { text: '&#91;TST&#93;Alpha' } }]) === '[TST]Alpha',
      'array text segments should decode CQ-escaped brackets'
    );

    sent.length = 0;
    const ping = await processIncoming(event({ text: '/w ping' }), sendMessage);
    assert(ping.replied === true, '/w ping should reply for owner');
    assert(sent.some((text) => text.includes('pong')), '/w ping should send pong');

    sent.length = 0;
    const status = await processIncoming(event({ text: '/w status' }), sendMessage);
    assert(status.replied === true, '/w status should reply for owner');
    assert(sent.some((text) => text.startsWith('[CQ:image,file=base64://iVBOR')), '/w status should render a PNG status card');

    sent.length = 0;
    const pureAt = await processIncoming(event({
      text: `[CQ:at,qq=${sanityBotQq}]`,
      atTargets: [sanityBotQq]
    }), sendMessage);
    assert(pureAt.replied === false, 'pure @ should not reply');
    assert(String(pureAt.reason || '').includes('@/媒体/卡片'), 'pure @ reason should explain placeholder-only message');

    sent.length = 0;
    const image = await processIncoming(event({ text: '[图片]' }), sendMessage);
    assert(image.replied === false, 'pure image should not reply');

    sent.length = 0;
    const nativeFetch = globalThis.fetch;
    const authoredLimitation = '这张我没法直接认，你给我描述一下？';
    const noticeRequests = [];
    try {
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        assert(url.href === 'https://api.deepseek.com/chat/completions', 'visual reply should use the configured chat provider');
        const request = JSON.parse(init.body);
        noticeRequests.push(request);
        const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
        if (request.stream) {
          const chunk = { id: 'sanity-stream', model: 'deepseek-chat', usage,
            choices: [{ index: 0, delta: { content: authoredLimitation }, finish_reason: 'stop' }] };
          return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
            headers: { 'Content-Type': 'text/event-stream' }
          });
        }
        return Response.json({ id: 'sanity-reply', model: 'deepseek-chat', usage,
          choices: [{ index: 0, message: { role: 'assistant', content: authoredLimitation }, finish_reason: 'stop' }] });
      };
      const visualAsk = await processIncoming(event({
        text: `[CQ:at,qq=${sanityBotQq}] 看看这张图 [图片]`,
        atTargets: [sanityBotQq]
      }), sendMessage);
      assert(visualAsk.replied === true, 'explicit visual inspection request should get a reply');
      assert(noticeRequests.length === 1 && JSON.stringify(noticeRequests[0]).includes('当前模型无法读取图片和表情包'),
        'the language model should receive the visual capability fact');
      assert(sent.length === 1 && sent[0] === authoredLimitation, 'send the model-authored visual limitation');
    } finally {
      globalThis.fetch = nativeFetch;
    }

    sent.length = 0;
    const externalBot = await processIncoming(event({
      userId: '10000009',
      nickname: '普通昵称',
      senderRole: 'admin',
      text: 'fetch failed？这bot是不是疯了'
    }), sendMessage);
    const afterExternalBot = readDb();
    const loggedExternalBot = afterExternalBot.messages.at(-1);
    assert(externalBot.replied === false, 'configured bot account should be ignored even after a rename');
    assert(String(externalBot.reason || '').includes('其他机器人'), 'external bot ignore reason should be explicit');
    assert(loggedExternalBot?.inContext === false, 'registered bot account should not enter context');

    sent.length = 0;
    const humanWithAiName = await processIncoming(event({
      userId: '10000010',
      nickname: '串串bot',
      text: '普通聊天消息'
    }), sendMessage);
    const loggedHumanWithAiName = readDb().messages.at(-1);
    assert(!String(humanWithAiName.reason || '').includes('其他机器人'), 'a nickname cannot establish bot identity');
    assert(loggedHumanWithAiName?.inContext !== false, 'human with a bot-like nickname should remain in context');

    sent.length = 0;
    const nakedSlash = await processIncoming(event({
      userId: sanityNormalUserQq,
      nickname: 'GroupAdmin',
      senderRole: 'admin',
      text: '/reset'
    }), sendMessage);
    assert(nakedSlash.replied === false, 'naked slash command should be ignored in group even for QQ admins');
    assert(sent.length === 0, 'naked slash command should not send Wuxin help');

    sent.length = 0;
    const typoCommand = await processIncoming(event({ text: '/w usgae' }), sendMessage);
    assert(typoCommand.replied === true, 'unknown /w command should reply briefly');
    assert(sent.length === 1 && sent[0].includes('未知 Wuxin 指令'), 'unknown /w command should not send full help');

    const mimoDecision = await decideReply({
      db: {
        ...db,
        settings: {
          ...db.settings,
          llmProvider: 'openai-compatible',
          apiBaseUrl: 'https://api.mimo-v2.com/v1',
          model: 'mimo-v2-omni',
          visionMode: 'auto'
        },
        messages: []
      },
      group: db.groups.find((group) => group.groupId === '990001'),
      userPolicy: { policy: 'normal', attentionLevel: 3, allowCommands: false },
      text: `[CQ:at,qq=${sanityBotQq}] 看看这张图 [图片]`,
      mentioned: true,
      userId: sanityNormalUserQq,
      images: [{ type: 'image', url: 'https://example.com/a.jpg' }]
    });
    assert(mimoDecision.shouldReply === true, 'mimo visual request should enter the ordinary reply path');

    sent.length = 0;
    const deniedGroupAdd = await processIncoming(event({
      groupId: '990002',
      userId: sanityNormalUserQq,
      nickname: 'NormalUser',
      text: '/w group add 普通人测试群'
    }), sendMessage);
    const deniedLog = readDb().commandLogs.at(-1);
    assert(deniedGroupAdd.replied === true, 'non-owner /w group add should reply with denial');
    assert(String(deniedGroupAdd.reason || '').includes('只有所有者'), 'non-owner /w group add should be denied');
    assert(deniedLog?.status === 'denied', 'non-owner /w group add should be logged as denied');
    assert(!readDb().groups.some((group) => String(group.groupId) === '990002'), 'non-owner /w group add must not create group');

    sent.length = 0;
    const ownerGroupAdd = await processIncoming(event({
      groupId: '990003',
      text: '/w group add SanityAddedGroup'
    }), sendMessage);
    const afterOwnerGroupAdd = readDb();
    const addedGroup = afterOwnerGroupAdd.groups.find((group) => String(group.groupId) === '990003');
    assert(ownerGroupAdd.replied === true, 'owner /w group add should reply');
    assert(addedGroup?.enabled === true, 'owner /w group add should create enabled group');
    assert(addedGroup?.mode === 'mention', 'new group should default to mention mode');

    sent.length = 0;
    await processIncoming(event({
      groupId: '990003',
      text: '/w group add SanityRenamedGroup'
    }), sendMessage);
    const renamedGroup = readDb().groups.find((group) => String(group.groupId) === '990003');
    assert(renamedGroup?.name === 'SanityRenamedGroup', 'owner /w group add should update existing group name');

    sent.length = 0;
    const invalidRate = await processIncoming(event({ text: '/w rate 2200' }), sendMessage);
    const lastCommand = readDb().commandLogs.at(-1);
    assert(invalidRate.replied === true, 'invalid /w rate should reply');
    assert(lastCommand?.status === 'invalid', 'invalid /w rate should be logged as invalid');
    assert(!readDb().commandLogs.some((log) => log.status === 'active'), 'completed commands should not leave active logs');

    console.log('sanity ok');
  } finally {
    fs.rmSync(sanityDataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
