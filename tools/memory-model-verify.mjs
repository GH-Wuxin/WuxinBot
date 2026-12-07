import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createTestDataDir, assertNotProduction, cleanupTestDir } from './test-isolation.mjs';

const dir = createTestDataDir('wuxin-memory-model');
assertNotProduction(dir);
const {ensureStore, readDb, updateDb, publicMemory} = await import('../server/store.ts');
const {processIncoming} = await import('../server/bot.ts');
const {recordMemoryObservation, maybeUpdateMemoryProfile, maybeRecordImageMemorySummary} = await import('../server/bot/memory.ts');
const {conversationMemory, memoryEvent} = await import('../server/bot/memoryScope.ts');
const {memoryPromptBlock, buildPrompt} = await import('../server/bot/prompt.ts');
const {waitForBackgroundTasks} = await import('../server/backgroundTasks.ts');
const {listPromptCalls} = await import('../server/promptStudio.ts');
const {withRequestTrace, startRequestTrace, listRequestTraces} = await import('../server/requestTrace.ts');
const {readProfile, readObservations} = await import('../server/bot/profileV3.ts');
ensureStore();
const nativeFetch = globalThis.fetch;
const calls = [];
let respond;
let seq = 0;
let imageFetches = 0;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url || input);
  if (url.host === 'gchat.qpic.cn') {
    imageFetches++;
    return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPioAAAAASUVORK5CYII=', 'base64'), {headers:{'content-type':'image/png'}});
  }
  assert.equal(url.hostname, '127.0.0.1', 'no external requests');
  const body = JSON.parse(init.body);
  const json = JSON.stringify(body.messages);
  const kind = json.includes('你在后台整理同一人在同一群里的长期记忆') ? 'review'
    : json.includes('你在后台整理同一人在同一群的画像') ? 'profile' : 'chat';
  calls.push({kind, body});
  const answer = await respond(kind, body);
  if (answer instanceof Response) return answer;
  const content = typeof answer === 'string' ? answer : JSON.stringify(answer);
  return Response.json({id:'fixture', model:'fixture', choices:[{index:0, message:{role:'assistant',content}, finish_reason:'stop'}],
    usage:{prompt_tokens:11, completion_tokens:5, total_tokens:16}});
};
after(async () => { await waitForBackgroundTasks(4000); globalThis.fetch=nativeFetch; cleanupTestDir(dir); });

const observed = (id='0', summary='喜欢安静的练习环境') =>
  ({id, safe:true, field:'preferences', source:'stated-preference', strength:'moderate', summary});
const patch = (text='练习时偏好安静', ids=['0']) =>
  ({updates:[{field:'preferences', text, ids, confidence:0.8, safe:true}], recent:[], remove:[]});
const ask = e => maybeUpdateMemoryProfile(e,{force:true,bypassCircuit:true});
const view = e => conversationMemory(readDb(), e);
function event(extra={}) {
  return {type:'group', groupId:'101', userId:'123456789', nickname:'PRIVATE_NICK', source:'onebot',
    messageId:String(++seq), text:'安静点', atTargets:[], images:[], ...extra};
}
function seed() {
  calls.length=0; imageFetches=0;
  respond = kind => kind==='review' ? {observations:[observed()]} : kind==='profile' ? patch() : '收到啦';
  updateDb(db=>{
    Object.assign(db.settings,{ownerQq:'90001', selfQq:'90002', llmEnabled:true, globalPaused:false,
      botNames:'pippi', memoryEnabled:true, memoryMinMessages:3, memoryUpdateEvery:3,
      tokenSavingMode:false, socialV2Enabled:false, presenceEnabled:false, pippiProgressReplies:false,
      thinkingNoticeMode:'off', levelUpNotifyEnabled:false, osuSearchEnabled:false,
      visionMode:'off', visionMemoryEnabled:true, llmProvider:'openai-compatible',
      apiBaseUrl:'http://127.0.0.1:29999/v1', model:'fixture', apiKey:'fixture-key', externalBotQqs:''});
    db.groups=['101','102'].map(groupId=>({groupId,name:'fixture',enabled:true,mode:'mention',cooldownSec:0,maxPerHour:500,randomImageEnabled:false}));
    db.users=[]; db.messages=[]; db.memories=[]; db.profileLogs=[]; db.usageEvents=[]; db.decisions=[];
  });
}
function capture(e, override={}) {
  let ticket;
  updateDb(db=>{
    const row={id:crypto.randomUUID(), sourceMessageId:e.messageId, accountId:db.settings.selfQq, type:e.type, groupId:e.groupId,
      userId:e.userId, role:'user', content:e.text, media:{images:e.images}, inContext:true, createdAt:new Date().toISOString(), ...override};
    db.messages.push(row);
    ticket=recordMemoryObservation(db,e,{policy:'normal'},row);
  });
  return ticket;
}
test('only scoped, redacted target text reaches the reviewer; only selected evidence reaches the profile and QQ prompt',async()=>{
  seed();
  const e=event({text:'茶。'});
  const other=event({groupId:'102',messageId:e.messageId,text:'OTHER_GROUP'});
  capture(e); capture(other); capture(event({userId:'123456788',text:'BYSTANDER'}));
  capture(event({text:'原话是“我喜欢猫”，这是翻译练习。RAW_SENTINEL sk-secretfixture abc@example.org 13800138000 https://example.invalid/key'}));
  capture(event({text:'我开玩笑的'}));
  updateDb(db=>{
    const owner=db.memories.find(m=>m.userId===e.userId);
    owner.summary='MIXED_LEGACY'; owner.manualNotes='LOCAL_NOTE';
    owner.samples=[{content:'OLD_REJECTED',usedForProfile:false}];
    conversationMemory(db,e).manualNotes='LOCAL_SCOPE_NOTE';
  });
  respond=(kind,body)=>{
    const raw=JSON.stringify(body);
    for(const secret of ['OTHER_GROUP','BYSTANDER','MIXED_LEGACY','OLD_REJECTED','LOCAL_NOTE','LOCAL_SCOPE_NOTE','PRIVATE_NICK',
      e.userId,'sk-secretfixture','abc@example.org','13800138000','example.invalid/key']) assert.ok(!raw.includes(secret),secret);
    if(kind==='review') {
      assert.ok(raw.includes('茶。') && raw.includes('RAW_SENTINEL'));
      return {observations:[observed('0','偏爱喝茶'),{...observed('1','RAW_SENTINEL'),safe:false},observed('2','电话 13800138000')]};
    }
    assert.equal(kind,'profile'); assert.ok(!raw.includes('RAW_SENTINEL') && raw.includes('偏爱喝茶'));
    return patch('平时喜欢喝茶');
  };
  const trace=startRequestTrace(e);
  const outcome=await withRequestTrace(typeof trace==='string'?trace:trace?.requestId || '',()=>ask(e));
  assert.ok(outcome.ok,JSON.stringify(outcome));
  assert.equal(outcome.accepted,1);
  assert.equal(view(e).samples.length,1);
  assert.equal(view(e).profileMeta.preferences.evidenceCount,1);
  assert.equal(view(e).pendingCount,0);
  assert.equal(view(other).pendingCount,1);
  assert.equal(readDb().usageEvents.filter(x=>x.kind==='llm-call').length,2);
  const persisted=JSON.stringify([readDb().memories,readDb().profileLogs,readDb().usageEvents,listPromptCalls(),listRequestTraces()]);
  assert.ok(!persisted.includes('RAW_SENTINEL') && !persisted.includes('sk-secretfixture'));
  assert.ok(!JSON.stringify(publicMemory(readDb().memories[0],false)).includes('pendingIds'));
  for(const saving of [false,true]) {
    const db={...readDb(),settings:{...readDb().settings,tokenSavingMode:saving}};
    const system=turn=>buildPrompt(db,db.groups.find(g=>g.groupId===turn.groupId),turn,{policy:'normal'})[0].content;
    assert.ok(system(e).includes('平时喜欢喝茶'));
    assert.ok(!system(other).includes('平时喜欢喝茶'));
    assert.ok(!system(e).includes('MIXED_LEGACY') && !system(e).includes('LOCAL_SCOPE_NOTE'));
    assert.equal(memoryPromptBlock({...db,settings:{...db.settings,selfQq:'different'}},e),'');
    assert.equal(memoryPromptBlock(db,{...e,type:'private',groupId:'private'}),'');
  }
});
test('identical words can be ignored or retained by model choice; no keyword fallback on failure',async()=>{
  seed();
  const e=event({text:'我喜欢这个？'}); capture(e);
  respond=()=>({observations:[]});
  assert.ok((await ask(e)).ok);
  assert.equal(view(e).samples.length,0);
  assert.equal(view(e).pendingCount,0);
  assert.equal(calls.length,1);
  capture(event({text:e.text}));
  respond=()=>'{BROKEN_PRIVATE_OUTPUT';
  assert.equal((await ask(e)).ok,false);
  assert.equal(view(e).pendingCount,1);
  assert.equal(view(e).samples.length,0);
  assert.ok(!JSON.stringify(readDb()).includes('BROKEN_PRIVATE_OUTPUT'));
  respond=kind=>kind==='review'?{observations:[observed()]}:patch();
  assert.ok((await ask(e)).ok);
  assert.equal(view(e).samples.length,1);
  assert.throws(()=>readObservations(JSON.stringify({observations:[observed('outside')]}),['0']));
  assert.throws(()=>readProfile(JSON.stringify(patch('伪造', ['outside'])),new Map()));
  assert.equal(readObservations(JSON.stringify({observations:[observed('0','[CQ:at,qq=all]')]}),['0']).length,0);
});
test('blocked, disabled, private, owner, foreign and out-of-context inputs are never queued',()=>{
  seed();
  assert.equal(capture(event({type:'private',groupId:'private'})),null);
  assert.equal(capture(event({userId:'90001'})),null);
  assert.equal(capture(event({userId:'90002'})),null);
  assert.equal(capture(event(),{accountId:'other'}),null);
  assert.equal(capture(event(),{inContext:false}),null);
  updateDb(db=>db.users.push({userId:'123456789',groupId:'101',policy:'blocked'}));
  assert.equal(capture(event()),null);
  updateDb(db=>{db.users=[];db.settings.memoryEnabled=false;});
  assert.equal(capture(event()),null);
  assert.equal(readDb().memories.length,0);
});
test('queued and in-flight work rechecks deletion, revocation, source visibility and account identity',async()=>{
  for(const revoke of [
    db=>{db.memories=[];},
    db=>{db.memories[0].enabled=false;},
    db=>{db.settings.memoryEnabled=false;},
    db=>{db.settings.llmEnabled=false;},
    db=>{db.settings.selfQq='another';},
    db=>{db.groups[0].enabled=false;},
    db=>{db.messages[0].inContext=false;},
    db=>{db.users=[{groupId:'101',userId:'123456789',policy:'blocked'}];},
    db=>{db.memories[0].profiles[0].revision++;},
  ]) {
    seed();
    const e=event();capture(e);
    respond=kind=>{ if(kind==='review') return {observations:[observed()]}; updateDb(revoke); return patch('DO_NOT_COMMIT'); };
    assert.equal((await ask(e)).ok,false);
    assert.ok(!JSON.stringify(readDb().memories).includes('DO_NOT_COMMIT'));
  }
});
test('in-flight arrivals remain pending, same-scope requests coalesce and failure logs exclude provider content',async()=>{
  seed(); const e=event();capture(e);
  respond=kind=>{if(kind==='review'){capture(event({text:'新消息'}));return {observations:[observed()]};}return patch();};
  const first=ask(e);assert.equal(first,ask(e));assert.ok((await first).ok);
  assert.equal(view(e).pendingCount,1);assert.equal(view(e).pendingIds.length,1);
  respond=()=>Response.json({error:{message:'PRIVATE_PROVIDER_ECHO'}},{status:400});
  assert.equal((await ask(e)).ok,false);
  assert.ok(!JSON.stringify([readDb(),listPromptCalls(),listRequestTraces()]).includes('PRIVATE_PROVIDER_ECHO'));
});
test('image observations use only the same message, store no image URL and cannot support a trait alone',async()=>{
  seed();updateDb(db=>{db.settings.visionMode='on';});
  const e=event({text:'发张图',images:[{url:'https://gchat.qpic.cn/secret-image'}]});
  const ticket=capture(e);
  assert.ok((await maybeRecordImageMemorySummary(ticket)).ok);
  assert.equal(imageFetches,1);
  assert.equal(view(e).samples[0].type,'image-summary');
  assert.ok(!JSON.stringify(view(e)).includes('secret-image'));
  assert.ok((await ask(e)).ok);
  assert.equal(view(e).preferences,undefined);
  assert.equal(view(e).pendingCount,0);
});
test('the real reply finishes while the memory model is stalled',async()=>{
  seed();
  const e=event({text:'[CQ:at,qq=90002] 你今天怎么样',atTargets:['90002']});
  capture(event());capture(event());
  const gate=Promise.withResolvers(), started=Promise.withResolvers();
  respond=async kind=>{
    if(kind==='review'){started.resolve();await gate.promise;return {observations:[]};}
    return '我今天很好。';
  };
  let timeout;
  const sent=[];
  try {
    const turn=processIncoming(e,async (_event,text)=>{sent.push(text);return {outcome:'confirmed_success',messageId:'receipt'};});
    const [reply]=await Promise.race([Promise.all([turn,started.promise]),new Promise((_,reject)=>{
      timeout=setTimeout(()=>reject(new Error('reply or background worker stalled: '+calls.map(c=>c.kind))),5000);
    })]);
    assert.ok(reply.replied);assert.ok(sent.some(text=>text.includes('我今天很好')));
    assert.equal(view(e).pendingCount,3);
  } finally {clearTimeout(timeout);gate.resolve();await waitForBackgroundTasks(5000);}
  assert.equal(view(e).pendingCount,0);
});

test('turning memory off and back on invalidates old work, including in-flight results',async()=>{
  seed(); const e=event(); capture(e);
  respond=kind=>{
    if(kind==='review') return {observations:[observed()]};
    updateDb(db=>{db.settings.memoryEnabled=false;});
    updateDb(db=>{db.settings.memoryEnabled=true;});
    return patch('REVOKED');
  };
  assert.equal((await ask(e)).ok,false);
  assert.equal(view(e).pendingIds.length,0);
  assert.equal(view(e).pendingCount,0);
  assert.ok(!JSON.stringify(view(e)).includes('REVOKED'));
});
test('a burst is batched without losing approved evidence or counting one source twice',async()=>{
  seed();
  const e=event();
  const reviewed=[];
  const aggregated=[];
  for(let i=0;i<73;i++) capture(event({text:'样本'+i}));
  respond=(kind,body)=>{
    const data=JSON.parse(body.messages.at(-1).content);
    if(kind==='review') {
      reviewed.push(...data.candidates.map(row=>row.text));
      return {observations:data.candidates.map(row=>observed(row.id,'观察'+row.text))};
    }
    aggregated.push(...data.evidence.map(row=>row.text));
    return patch('练习时偏好安静',data.evidence.flatMap(row=>[row.id,row.id]));
  };
  const results=await Promise.all(Array.from({length:40},()=>ask(e)));
  assert.ok(results.every(r=>r.ok));
  assert.equal(new Set(reviewed).size,73);
  assert.equal(new Set(aggregated).size,73);
  assert.deepEqual(calls.map(c=>c.kind),['review','review','review','review','profile','profile']);
  assert.equal(view(e).samples.length,73);
  assert.equal(view(e).profileMeta.preferences.evidenceCount,25);
  assert.equal(view(e).pendingCount,0);
});
test('group and pair summaries use anonymous visible speakers and respect explicit model decisions',async()=>{
  seed();
  const {updateGroupProfile}=await import('../server/bot/groupProfile.ts');
  const {updateRelationshipProfile}=await import('../server/bot/relationshipProfile.ts');
  const a='123456789',b='123456788';
  for(let i=0;i<12;i++) capture(event({userId:i%2?a:b,text:'好'}));
  capture(event({text:'OTHER_ACCOUNT'}),{accountId:'other'});
  capture(event({text:'OTHER_ROOM',groupId:'102'}));
  capture(event({text:'DO_NOT_INCLUDE',userId:'blocked'}));
  updateDb(db=>{db.users.push({userId:'blocked',groupId:'101',policy:'blocked'});});
  let save=false;
  respond=(_kind,body)=>{
    const raw=JSON.stringify(body.messages);
    for(const marker of [a,b,'PRIVATE_NICK','OTHER_ROOM','OTHER_ACCOUNT','DO_NOT_INCLUDE']) assert.ok(!raw.includes(marker));
    return {safe:true,shouldSave:save,interactionStyle:'接梗',tone:'轻松',confidence:0.8,
      atmosphere:'轻松',topics:'练习',humorStyle:'接梗',pace:'平稳',boundaries:'尊重成员',botStrategy:'自然回应'};
  };
  assert.ok((await updateGroupProfile(readDb(),'101')).ok);
  assert.ok((await updateRelationshipProfile(readDb(),'101',a,b)).skipped);
  assert.equal(readDb().relationshipProfiles.length,0);
  save=true;
  assert.ok((await updateRelationshipProfile(readDb(),'101',a,b)).ok);
  assert.equal(readDb().relationshipProfiles[0].interactionStyle,'接梗');
});

test('a fresh process sees only the approved scope and can resume pending references',async()=>{
  seed();
  const a=event(), b=event({groupId:'102',text:'MUST_NOT_ENTER_PROFILE'});
  capture(a); capture(b);
  assert.ok((await ask(a)).ok);
  const child=spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {readDb} from './server/store.ts';
    import {conversationMemory} from './server/bot/memoryScope.ts';
    import {memoryPromptBlock} from './server/bot/prompt.ts';
    const db=readDb();
    const a={type:'group',groupId:'101',userId:'123456789'};
    const b={...a,groupId:'102'};
    assert.ok(memoryPromptBlock(db,a).includes('练习时偏好安静'));
    assert.equal(memoryPromptBlock(db,b),'');
    assert.equal(conversationMemory(db,b).pendingIds.length,1);
    assert.ok(!JSON.stringify(db.memories).includes('MUST_NOT_ENTER_PROFILE'));
  `],{encoding:'utf8',env:{...process.env,DATA_DIR:dir}});
  assert.equal(child.status,0,child.stderr);
});

test('disabling a member cancels even a quick off/on cycle and drops pending references',async()=>{
  seed(); const e=event();capture(e);
  respond=kind=>{
    assert.equal(kind,'review');
    updateDb(db=>{db.memories[0].enabled=false;});
    updateDb(db=>{db.memories[0].enabled=true;});
    return {observations:[observed()]};
  };
  assert.equal((await ask(e)).ok,false);
  assert.equal(view(e).samples.length,0);
  assert.equal(view(e).pendingIds.length,0);
  assert.equal(calls.length,1);
});

test('a complete batch arriving during inference runs without waiting for a further message',async()=>{
  seed();
  const e=event();capture(e);
  let rounds=0;
  respond=kind=>{
    if(kind==='profile') return patch();
    if(++rounds===1) for(let i=0;i<4;i++) capture(event({text:'后续发言'+i}));
    return {observations:[observed()]};
  };
  assert.ok((await ask(e)).ok);
  await waitForBackgroundTasks(5000);
  assert.equal(rounds,2);
  assert.equal(view(e).pendingCount,0);
  assert.equal(view(e).samples.length,2);
});
