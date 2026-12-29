import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTestDataDir, assertNotProduction, cleanupTestDir } from './test-isolation.mjs';

const dir = createTestDataDir('wuxin-command-contracts');
assertNotProduction(dir);
process.env.DATA_DIR = dir;
process.env.NODE_ENV = 'test';
const original = globalThis.fetch;
const inputs = [];
try {
  const { readDb, updateDb, ensureStore } = await import('../server/store.ts');
  const { processIncoming, oneBotToInternal } = await import('../server/bot.ts');
  const { prepareOneBotDelivery } = await import('../server/onebot.ts');
  const { waitForBackgroundTasks } = await import('../server/backgroundTasks.ts');
  const { startRecalc, finishRecalc, tickRecalc } = await import('../server/health.ts');
  const { handleOwnerCommand } = await import('../server/bot/ownerCommands.ts');
  const { availableCommands } = await import('../server/bot/owner/help.ts');
  const { publicReason, selectSummary } = await import('../server/bot/owner/conversation.ts');
  const { runtimeCapabilities } = await import('../server/bot/introspection.ts');
  const { OWNER_COMMANDS, matchOwnerCommand, normalizeCommandPermissions } = await import(
    '../server/bot/commands/owner.meta.ts'
  );
  const { OWNER_HANDLER_REGISTRY } = await import('../server/bot/owner/registry.ts');
  const { runReplyProcess, listReplyProcesses } = await import('../server/bot/replyProcesses.ts');
  ensureStore();
  let seq = 0;
  const owner = '90001',
    account = '90002',
    member = '70001',
    groupId = '81001';
  const incoming = (text, opts = {}) => ({
    text,
    source: 'onebot',
    type: 'group',
    groupId,
    userId: member,
    nickname: '测试成员',
    senderRole: 'member',
    raw: { self_id: account },
    atTargets: [],
    images: [],
    messageId: 'fixture-' + ++seq,
    ...opts,
  });
  const own = { userId: owner },
    priv = { ...own, type: 'private', groupId: 'private' },
    admin = { senderRole: 'admin' };
  const call = async (text, opts = {}) => {
    const sent = [];
    const deliveries = [];
    const event = incoming(text, opts);
    const result = await processIncoming(event, async (target, msg, options) => {
      sent.push(msg);
      deliveries.push(prepareOneBotDelivery(target, msg, options));
      return { outcome: 'confirmed_success', messageId: 'response-' + seq };
    });
    return {
      sent,
      deliveries,
      result,
      event,
      status: readDb().commandLogs.findLast((x) => x.messageId === event.messageId)?.status,
    };
  };
  const row = (id, opts = {}) => ({
    id: String(id),
    sourceMessageId: String(id),
    requestId: 'request' + id,
    role: 'user',
    type: 'group',
    groupId,
    accountId: account,
    userId: member,
    content: 'visible ' + id,
    inContext: true,
    createdAt: new Date(Date.now() - 30000).toISOString(),
    ...opts,
  });
  globalThis.fetch = async (url, init) => {
    const u = new URL(url.url || url);
    assert.equal(u.hostname, '127.0.0.1');
    if (u.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'fixture' }, { id: 'next' }] });
    const body = JSON.parse(init.body);
    inputs.push(body.messages.at(-1).content);
    return Response.json({
      id: 'fixture',
      model: 'fixture',
      choices: [
        { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '大家在讨论本周的比赛。' } },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
    });
  };
  updateDb((db) => {
    Object.assign(db.settings, {
      selfQq: account,
      ownerQq: owner,
      globalPaused: false,
      llmEnabled: true,
      tokenSavingMode: false,
      llmProvider: 'openai-compatible',
      apiBaseUrl: 'http://127.0.0.1:29999/v1',
      apiKey: 'fake',
      model: 'fixture',
      personalityPrompt: 'PRIVATE_DRAFT',
      thinkingNoticeMode: 'off',
      socialV2Enabled: true,
      stickerDeliveryMode: 'off',
      presenceEnabled: false,
    });
    Object.assign(db.settings.commandPermissions, {
      modelSet: 'guest',
      modelShow: 'guest',
      pause: 'guest',
      memberPolicy: 'guest',
      recalc: 'guest',
      refresh: 'guest',
    });
    db.groups = [groupId, '81002'].map((id) => ({
      groupId: id,
      name: '模拟群',
      mode: 'mention',
      enabled: true,
      randomImageEnabled: false,
      pippiDrawEnabled: false,
      cooldownSec: 0,
      maxPerHour: 20,
    }));
    db.users = [{ groupId, userId: '70004', commandRoleId: 'owner', allowCommands: true }];
    db.messages = [];
    db.decisions = [];
    db.commandLogs = [];
    db.osuBindings = {};
    db.experience = { [member]: { level: 3, xp: 335, activeDays: 12 } };
    db.groupExperience = { [groupId + ':' + member]: { userId: member, xpInGroup: 52 } };
  });
  for (const e of OWNER_COMMANDS) {
    assert.ok(OWNER_HANDLER_REGISTRY[e.execution.handlerKey], e.id);
    const head = {
      summarizeLarge: 'summarize 100',
      modelSet: 'model next',
      whyRequest: 'why qq:12345:67890',
      groupProfileEdit: 'group profile update',
    }[e.id] || e.path;
    assert.equal(matchOwnerCommand(['/w', ...head.split(' ')])?.id, e.id, e.path);
  }
  const permissions = normalizeCommandPermissions(
    readDb().settings.commandPermissions,
    readDb().settings.commandRoles
  );
  assert.equal(permissions.modelSet, 'owner');
  assert.equal(permissions.info, 'guest');
  for (const who of [{}, admin, { senderRole: 'owner' }, { userId: '70004' }, { ...own, accountId: 'wrong' }]) {
    for (const cmd of [
      'model next',
      'model list',
      'refresh',
      'recalc',
      'llm off',
      'tasks',
      'stop rp-any',
      'health',
      'osu clear cache',
      'osu clear cooldown 11',
      'osu clear recommend 11',
      '好感榜 全局',
    ]) {
      const x = await call('/w ' + cmd, who);
      assert.equal(x.status, 'denied', cmd);
      assert.ok(!x.sent.join('').includes('PRIVATE_DRAFT'));
    }
  }
  for (const who of [{}, admin, own]) {
    for (const cmd of ['sysfacts on', 'prompt set public', 'thinking off', 'preset sleep']) {
      const x = await call('/w ' + cmd, who);
      assert.equal(x.status, 'invalid', cmd);
      assert.ok(!x.sent.join('').includes('PRIVATE_DRAFT'));
    }
  }
  assert.equal(readDb().settings.personalityPrompt, 'PRIVATE_DRAFT');
  assert.equal(readDb().settings.model, 'fixture');
  assert.equal(readDb().settings.llmEnabled, true);
  assert.equal(readDb().settings.globalPaused, false);
  const impersonation = await handleOwnerCommand(incoming('/w pause'), undefined, {
    isOwner: true,
    isAdmin: true,
  });
  assert.equal(impersonation.status, 'denied');
  assert.equal((await call('/wuxin MODEL LIST', priv)).status, 'ok');
  assert.equal(readDb().settings.model, 'fixture');
  assert.equal((await call('/w model invalid', priv)).status, 'invalid');
  assert.equal((await call('/w model next', priv)).status, 'ok');
  assert.equal(readDb().settings.model, 'next');
  const listModels = await call('/wuxin MODEL LIST', own);
  assert.equal(listModels.status, 'ok');
  assert.equal(listModels.deliveries[0].endpoint, '/send_group_forward_msg');
  assert.match(JSON.stringify(listModels.deliveries[0].body), /fixture/);
  assert.equal((await call('/w model fixture', own)).status, 'ok');
  assert.equal(readDb().settings.model, 'fixture');
  assert.match((await call('/w model show', own)).sent[0], /fixture/);
  assert.equal((await call('/w llm off', own)).status, 'ok');
  assert.equal(readDb().settings.llmEnabled, false);
  assert.equal((await call('/w summarize 10')).status, 'denied');
  const ping = await call('/w ping');
  assert.equal(ping.status, 'ok');
  const why = '/w why qq:' + groupId + ':' + ping.event.messageId;
  const diag = await call(why, own);
  assert.equal(diag.status, 'ok');
  assert.deepEqual(diag.deliveries.map(d => d.endpoint), ['/send_private_forward_msg', '/send_group_msg']);
  assert.equal(diag.deliveries[0].body.user_id, Number(owner));
  assert.deepEqual(diag.deliveries[0].facts.addressedTo, [owner]);
  assert.match(JSON.stringify(diag.deliveries[0].body), /completed/);
  assert.doesNotMatch(JSON.stringify(diag.deliveries[1].body), /completed|SEND/);
  const deniedTrace = await call(why, admin);
  assert.equal(deniedTrace.status, 'denied');
  assert.ok(deniedTrace.deliveries.every(d => d.endpoint === '/send_group_msg'));
  assert.equal((await call('/w health', own)).status, 'ok');
  await call('/w llm on', priv);
  assert.equal(readDb().settings.llmEnabled, true);
  assert.equal((await call('/w refresh', own)).status, 'ok');
  await waitForBackgroundTasks();
  startRecalc(4, 'PRIVATE_RECALC_LABEL');
  tickRecalc();
  for (const cmd of ['refresh', 'recalc']) {
    const progress = await call('/w ' + cmd, own);
    assert.equal(progress.status, 'ok');
    assert.match(progress.sent[0], /1\/4/);
    assert.doesNotMatch(progress.sent[0], /PRIVATE_RECALC_LABEL/);
  }
  finishRecalc('done');
  updateDb((db) => {
    db.osuTypeAnalyses = [{ osuUserId: 11 }];
    db.osuRecommendations = [{ osuUserId: 11 }, { osuUserId: 22 }];
    db.osuRecommendCooldowns = { 11: Date.now(), 22: Date.now() };
  });
  assert.equal((await call('/w osu clear cooldown 11', own)).status, 'ok');
  assert.deepEqual(Object.keys(readDb().osuRecommendCooldowns), ['22']);
  assert.equal(readDb().osuRecommendations.length, 2);
  assert.equal((await call('/w osu clear recommend 22', own)).status, 'ok');
  assert.deepEqual(readDb().osuRecommendations.map(r => r.osuUserId), [11]);
  assert.equal((await call('/w osu clear cache', own)).status, 'ok');
  assert.deepEqual(readDb().osuTypeAnalyses, []);
  assert.equal((await call('/w draw on', admin)).status, 'denied');
  await call('/w draw on', own);
  assert.deepEqual(
    readDb().groups.map((g) => g.pippiDrawEnabled),
    [true, false]
  );
  await call('/w image off', own);
  const release = Promise.withResolvers();
  const running = [
    { groupId, nickname: 'LOCAL', messageId: 'x' },
    { groupId: '81002', nickname: 'OTHER_ROOM', messageId: 'fixture-' + (seq + 1) },
    { groupId: 'private', nickname: 'PRIVATE_NAME', messageId: 'z' },
  ].map(meta => runReplyProcess({ userId: member, ...meta }, () => release.promise));
  const active = listReplyProcesses();
  assert.equal(active.length, 3);
  const tasks = await call('/w tasks', own);
  const jobList = tasks.deliveries[0].body.messages.map(node => node.data.content).join('\n');
  assert.match(jobList, /LOCAL/);
  assert.doesNotMatch(jobList, /OTHER_ROOM|PRIVATE_NAME|模拟群/);
  assert.equal(jobList.split('rp-').length - 1, 3);
  for (const job of active) assert.ok(jobList.includes(job.id));
  assert.match(JSON.stringify((await call('/w tasks', priv)).deliveries[0].body), /PRIVATE_NAME/);
  assert.equal((await call('/w stop ' + active[1].id, admin)).status, 'denied');
  assert.equal((await call('/w stop ' + active[1].id, own)).status, 'ok');
  assert.deepEqual(
    listReplyProcesses().map((x) => x.aborted),
    [false, true, false]
  );
  release.resolve();
  await Promise.all(running);
  console.log('PASS owner controls in groups, private diagnostics, task isolation, stop-by-ID and role checks');
  const db = readDb(),
    event = incoming('/w help');
  const list = availableCommands({ event, commandDb: db, permissions: { isAdmin: false } });
  const caps = runtimeCapabilities(db, event);
  for (const id of ['info', 'osuUpdate', 'skillCompare', 'lv', 'me', 'nick', 'style']) {
    assert.ok(
      list.some((m) => m.id === id),
      id
    );
    assert.equal(caps.find((c) => c.id === 'command.wuxin.pippi.' + id)?.state, 'command_only', id);
  }
  assert.ok(!list.some((m) => m.role === 'owner'));
  assert.ok(!caps.some((c) => c.id.endsWith('.modelSet')));
  for (const [file, cmd] of Object.entries({
    help: 'help',
    osu: 'help osu',
    my: 'my',
    status: 'status',
    lv: 'lv',
    top: 'top',
  })) {
    const { sent } = await call('/w ' + cmd);
    assert.equal(sent.length, 1);
    assert.ok(sent[0].startsWith('[CQ:image,file=base64://iVBOR'), cmd);
    if (process.env.WUXIN_COMMAND_PREVIEW_DIR)
      fs.writeFileSync(
        path.join(process.env.WUXIN_COMMAND_PREVIEW_DIR, file + '.png'),
        Buffer.from(sent[0].split('base64://')[1].slice(0, -1), 'base64')
      );
  }
  assert.equal((await call('/w info')).status, 'invalid');
  assert.equal((await call('/w bind')).status, 'invalid');
  assert.equal((await call('/w unbind')).status, 'ok');
  updateDb((db) => {
    db.groups[0].mode = 'osu';
  });
  const menu = (await call('/w help')).sent;
  assert.equal(menu.length, 1);
  assert.deepEqual(menu, (await call('/w osu help')).sent);
  assert.equal((await call('/w me')).sent.length, 0);
  assert.equal((await call('/w llm off', admin)).sent.length, 0);
  assert.equal(readDb().settings.llmEnabled, true);
  assert.equal((await call('/w llm off', own)).status, 'ok');
  assert.equal(readDb().settings.llmEnabled, false);
  assert.equal((await call('/w llm on', own)).status, 'ok');
  assert.equal((await call(why, own)).status, 'ok');
  assert.equal((await call('/w why', own)).sent.length, 0);
  assert.equal((await call('/w 好感排名 global', own)).deliveries[0].endpoint, '/send_private_msg');
  assert.equal((await call('/w 好感榜', own)).sent.length, 0);
  assert.equal(readDb().groups[0].mode, 'osu');
  assert.equal((await call('/w ping', own)).sent.length, 0);
  updateDb((db) => {
    db.groups[0].mode = 'mention';
    db.settings.commandPermissions.lv = 'admin';
    db.experience[member].level = 0;
  });
  assert.equal((await call('/w lv')).status, 'denied');
  assert.equal((await call('/w style hello')).status, 'denied');
  assert.equal(inputs.length, 0);
  console.log('PASS registration, Pippi permissions, command cards, osu-only help, aliases and level checks');

  const rows = Array.from({ length: 106 }, (_, i) => row(i));
  const excluded = [
    { modelExcluded: true },
    { inContext: false },
    { accountId: 'different' },
    { accountId: '' },
    { groupId: 'other' },
    { type: 'private' },
    { userId: '70003' },
    { role: 'assistant', originModule: 'random_image', deliveryOutcome: 'confirmed_success' },
    { role: 'assistant', originModule: 'notice' },
    { role: 'user', createdAt: '2022-02-10T00:00:00Z', modelExcluded: true },
  ].map((opts, i) => row('deny' + i, { ...opts, content: 'FORBIDDEN ' + i }));
  updateDb((db) => {
    db.messages = [...rows, ...excluded];
    db.users.push({ userId: '70003', groupId, policy: 'blocked' });
    db.decisions = [
      {
        groupId,
        messageId: '105',
        userId: member,
        requestId: 'request105',
        shouldReply: false,
        reason: 'PRIVATE_DECISION',
      },
    ];
  });
  for (const arg of ['1', '-5', '5junk', '4', '1.5', '501', '0m', 'topic']) {
    assert.equal((await call('/w summarize ' + arg)).status, 'invalid', arg);
  }
  assert.equal((await call('/w summarize 100')).status, 'denied');
  assert.equal((await call('/w summarize 1h')).status, 'denied');
  assert.equal((await call('/w summarize 10', { replyMessageId: 'deny0' })).status, 'invalid');
  assert.equal(inputs.length, 0);
  assert.equal((await call('/w summarize 5 比赛')).status, 'ok');
  assert.equal(inputs.length, 1);
  assert.ok(!inputs[0].includes('FORBIDDEN') && !inputs[0].includes(member));
  assert.equal(JSON.parse(inputs[0]).messages.length, 5);
  assert.equal(JSON.parse(inputs[0]).topic, '比赛');
  const scoped = readDb();
  assert.equal(selectSummary(scoped, { ...event, replyMessageId: '99' }, []).rows.length, 7);
  assert.equal(selectSummary(scoped, event, ['5m']).rows.length, 106);
  assert.equal(publicReason(scoped, { ...event, replyMessageId: 'deny0' }), undefined);
  assert.equal(publicReason(scoped, { ...event, replyMessageId: '104' }), undefined);
  const quote = {
    self_id: account,
    message_type: 'group',
    group_id: groupId,
    user_id: member,
    message_id: 'native-quote',
    message: [
      { type: 'reply', data: { id: '105' } },
      { type: 'at', data: { qq: account } },
      { type: 'text', data: { text: ' /w why' } },
    ],
  };
  const normalized = oneBotToInternal(quote);
  assert.equal(normalized.text, '/w why');
  assert.equal(normalized.replyMessageId, '105');
  quote.message.at(-1).data.text = ' /w mode silent';
  assert.ok(!oneBotToInternal(quote).text.startsWith('/w'), 'a reply mention cannot invoke management actions');
  const answer = publicReason(scoped, { ...event, replyMessageId: '105' });
  assert.ok(answer && !answer.includes('PRIVATE_DECISION'));
  const picture = row('photo', {
    role: 'assistant',
    originModule: 'random_image',
    deliveryOutcome: 'confirmed_success',
  });
  assert.match(publicReason({ ...scoped, messages: [picture] }, { ...event, replyMessageId: 'photo' }), /随机图/);
  assert.equal(
    publicReason({ ...scoped, messages: [picture] }, { ...event, groupId: 'another', replyMessageId: 'photo' }),
    undefined
  );
  console.log(
    'PASS summary ranges, authorization, sender anonymization, exclusion flags, scoped quotes and random images'
  );
} finally {
  globalThis.fetch = original;
  cleanupTestDir(dir);
}
