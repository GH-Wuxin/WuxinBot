import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import {WebSocketServer} from 'ws';
import {createTestDataDir,assertNotProduction,cleanupTestDir} from './test-isolation.mjs';

// Real router + executor + OneBot bridge + API client + HTML renderer.
// All transports are fixtures; no QQ sends, upstream requests or production writes.
const dataDir=createTestDataDir('wuxin-fallback-routing');
assertNotProduction(dataDir);
Object.assign(process.env,{NODE_ENV:'test',BRIDGE_OUTPUT_DIR:path.join(dataDir,'bridge'),
  BRIDGE_SETTLE_MS:'10',BRIDGE_MAX_POST_REPLY_MS:'30',OSU_CLIENT_ID:'fixture',OSU_CLIENT_SECRET:'fixture',
  OSU_TOKEN_URL:'http://auth.test/oauth/token',OSU_API_BASE_URL:'http://api.test/api/v2',OSU_API_MIN_INTERVAL_MS:'0'});
const source=relative=>process.env.FALLBACK_VERIFY_ROOT
  ? pathToFileURL(path.join(process.env.FALLBACK_VERIFY_ROOT,relative)).href
  : new URL('../'+relative,import.meta.url).href;
const wss=new WebSocketServer({host:'127.0.0.1',port:0});
await new Promise(resolve=>wss.once('listening',resolve));
for(const bot of ['KANON','YUMU','LAZYBOT','HYDRANT'])process.env['BRIDGE_URL_'+bot]=`ws://127.0.0.1:${wss.address().port}`;
const bridgeEvents=[],requests=[];
let bridgeMode='reply',recentMode='normal';
wss.on('connection',socket=>socket.on('message',data=>{
  const message=JSON.parse(String(data));if(message.post_type!=='message')return;
  bridgeEvents.push(message);
  if(bridgeMode==='drop')return socket.close();
  const reply = bridgeMode === 'image'
    ? [{ type: 'image', data: { file: 'https://fixture.invalid/score.png' } }]
    : 'Original fixture panel';
  socket.send(JSON.stringify({action:'send_msg',params:{message:reply},echo:'fixture'}));
}));
const user={id:707,username:'Bound Player',country_code:'CN',statistics:{pp:4321,play_count:100,hit_accuracy:97,grade_counts:{ss:7,ssh:2,s:10,sh:3,a:23}}};
const score=(id,extra={})=>({id,user_id:707,passed:true,rank:'A',pp:100+id,accuracy:.97,max_combo:500,mods:[],
  statistics:{count_300:400,count_100:20,count_50:3,count_miss:1},created_at:'2026-10-28T10:00:00Z',
  beatmap:{id:10000+id,difficulty_rating:5.2,version:'Fixture',max_combo:800},beatmapset:{title:'Fixture '+id,artist:'Fixture'},...extra});
const recent=[score(1,{passed:false,rank:'F'}),score(2),score(3,{passed:false,rank:'F'}),score(4)];
const realFetch=globalThis.fetch;
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
globalThis.fetch=async(input,options={})=>{
  const url=new URL(String(input));requests.push({url,method:options.method || 'GET'});
  if(url.origin==='http://auth.test')return json({access_token:'fixture',expires_in:3600});
  if(url.hostname==='a.ppy.sh') {
    const pixel=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jOioAAAAASUVORK5CYII=','base64');
    const response=new Response(pixel,{headers:{'content-type':'image/png'}});Object.defineProperty(response,'url',{value:url.href});return response;
  }
  if(url.origin==='http://pplus.test') {
    if(url.pathname==='/auth/token')return json({code:200,data:'fixture'});
    assert.equal(url.pathname,'/player/jobs/status');assert.equal(options.method || 'GET','GET');
    return json({code:200,data:{id:'707',status:'completed',result:{performances:{pp:4321,ppJumpAim:600,ppFlowAim:400,ppSpeed:300,ppStamina:200,ppPrecision:100,ppAcc:300}}}});
  }
  assert.equal(url.origin,'http://api.test',`Unmocked network: ${url.origin}`);
  if(/\/users\/[^/]+\/osu$/.test(url.pathname))return json(user);
  if(/\/scores\/recent$/.test(url.pathname))return json(recentMode==='empty' ? [] : recent.slice(0,Number(url.searchParams.get('limit'))));
  if(/\/scores\/best$/.test(url.pathname))return json(Array.from({length:Number(url.searchParams.get('limit'))},(_,i)=>score(i+1)));
  const specific=/\/beatmaps\/(\d+)\/scores\/users\/707$/.exec(url.pathname);
  if(specific) {
    const bid = Number(specific[1]);
    const mods = bid === 10012 ? ['DT'] : bid === 10013 ? [{ acronym: 'CL' }] : url.searchParams.getAll('mods[]');
    return bid === 99999 ? json({},404) : json({score:score(bid-10000,{mods})});
  }
  if(/\/attributes$/.test(url.pathname))return json({attributes:{star_rating:6.7}});
  throw Error('Unexpected API path '+url.pathname);
};
let checks=0,seq=0,closeBrowser;
const check=(name,fn)=>{fn();checks++;console.log('PASS '+name);};
try {
  const {ensureStore,readDb,writeDb}=await import(source('server/store.ts'));
  const {handleQuickCommand,matchQuickCommand}=await import(source('server/bot/quickRouter.ts'));
  const {executeInternalBotCommand,executeToolCall,runToolLoop}=await import(source('server/bots/executor.ts'));
  closeBrowser=(await import(source('server/bots/skillCard/browser.ts'))).closeSkillCardBrowser;
  ensureStore();const db=structuredClone(readDb());
  Object.assign(db.settings,{globalPaused:false,pplusBaseUrl:'http://pplus.test',pplusClientId:'fixture',pplusClientSecret:'fixture'});
  db.groups=[{groupId:'991337',enabled:true,mode:'chat'}];
  db.osuBindings={'10001':{osuUserId:707,osuUsername:user.username},'10002':{osuUserId:707,osuUsername:user.username}};
  writeDb(db);
  const invoke=async(text,atTargets=[])=>{
    const event={source:'gui',type:'group',messageId:`fallback-${++seq}`,groupId:'991337',userId:'10001',nickname:'Fixture',text,atTargets,raw:{}};
    const sent=[],before=bridgeEvents.length,start=performance.now();
    const result=await handleQuickCommand(event,async(_event,content)=>sent.push(content),db,matchQuickCommand(event),{isOwner:false,isAdmin:false});
    const content=readDb().messages.filter(m=>m.role==='assistant').at(-1)?.content || '';
    return {sent,result,content,bridgeCount:bridgeEvents.length-before,ms:Math.round(performance.now()-start)};
  };
  const verifyImage=(sent,count=1)=>{
    const urls=[...sent.join('\n').matchAll(/\[CQ:image,file=([^\]]+)\]/g)].map(match=>match[1]);assert.equal(urls.length,count);
    for(const url of urls) {
      const file=fileURLToPath(url);assert.equal(path.dirname(file),path.join(dataDir,'wuxin-query-cards'));
      const png=fs.readFileSync(file);assert.equal(png.subarray(1,4).toString(),'PNG');
      assert.equal(png.readUInt32BE(16),1280);assert.equal(png.readUInt32BE(20),720);
    }
  };
  const success=await invoke('!re');
  check('successful original reply remains unchanged',()=>{assert.deepEqual(success.sent,['Original fixture panel']);assert.equal(success.bridgeCount,1);assert.equal(requests.length,0);});
  bridgeMode='drop';
  for(const [command,expected,count] of [
    ['!re','BID 10001',1],['!pr #2','BID 10004',1],['/rp','BID 10002',1],['!p','BID 10002',1],
    ['!bp 3-5','#3 BID 10003',1],['!bplist 1-100','#1 BID 10001',13],
    ['!score 10009 +HD','BID 10009',1],['!score 99999 +HD','没有 BID 99999 +HD',1],
    ['!info','玩家资料',1],['/profile','玩家资料',1],['/plus','PP+ 六维表现',1],
    ['~','玩家资料',1],['查','玩家资料',1],['!pm','暂未提供对应的 Wuxin 备用数据',1],
    ['!re Bound Player :mania','目前仅支持 osu!standard',1],
  ]) {
    const result=await invoke(command,command==='查' ? ['10002'] : []);
    check(`single-bridge fallback ${command} (${result.ms} ms)`,()=>{
      assert.equal(result.bridgeCount,1,'Must not retry or change external bots');assert.match(result.content,new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')));verifyImage(result.sent,count);
    });
  }
  check('PP+ never starts calculation during fallback',()=>assert.equal(requests.some(r=>r.url.pathname==='/player/jobs'),false));
  check('score filter preserved in API fallback',()=>assert(requests.filter(r=>r.url.pathname.includes('/scores/users/')).every(r=>r.url.searchParams.getAll('mods[]').join(',')==='HD')));
  const direct=await executeInternalBotCommand('kanon','score_image','',{db,userId:'10001',groupId:'991337',toolArgs:{source:'recent_pass'}});
  check('score_image uses actual passed score and own renderer',()=>{assert.equal(direct.renderer,'wuxin_card');assert.match(direct.content,/BID 10002/);verifyImage(direct.images);});
  // Distinct limit cache key makes this a fresh empty response.
  recentMode='empty';
  const absent=await invoke('!re #99');
  check('empty source returns failure image without substituting data',()=>{assert.match(absent.content,/没有第 99 条/);verifyImage(absent.sent);});
  const toolContext={db,userId:'10001',groupId:'991337',event:{type:'group',userId:'10001',groupId:'991337',text:'draw recent pass'}};
  const card = args => executeToolCall({
    id: 'card-' + ++seq, type: 'function',
    function: { name: 'osu_send_score_card', arguments: JSON.stringify({ username: 'Bound Player', ...args }) },
  }, toolContext);
  const map = { source: 'beatmap_score', beatmap_id: 10011 };
  const beforeInvalid = [requests.length, bridgeEvents.length];
  for (const invalid of [{}, { capability: 'bp' }, { source: 'invalid' }, { source: 'bp' }, { source: 'bp_range', bp_end: 7 },
    { beatmap_id: 10011 }, { ...map, mods: 'HDNM' }, { source: 'recent_pass', mods: 'DT' }]) {
    const result = await card(invalid);
    assert.equal(result.ok, false);
    assert.equal(result.images?.length || 0, 0);
  }
  await assert.rejects(executeInternalBotCommand('kanon', 'score_image', '', {
    db, userId: '10001', toolArgs: { beatmap_id: 10011 },
  }), /source/);
  check('invalid card requests never query BP1 or send a bridge command', () => {
    assert.deepEqual([requests.length, bridgeEvents.length], beforeInvalid);
  });
  // No external renderer is connected in this fixture. Check the actual
  // requested ranks at the osu! API boundary, before the render step.
  for (const [args, limit] of [[{ source: 'bp', bp_rank: 17 }, 17],
    [{ source: 'bp_range', bp_start: 22, bp_end: 37 }, 37]]) {
    const start = requests.length;
    await card(args);
    const best = requests.slice(start).filter(r => r.url.pathname.endsWith('/scores/best'));
    check('BP card uses requested limit ' + limit, () => {
      assert.deepEqual(best.map(r => Number(r.url.searchParams.get('limit'))), [limit]);
    });
  }
  const range = await executeToolCall({
    id: 'text-range', type: 'function',
    function: { name: 'osu_get_best_scores', arguments: JSON.stringify({ username: 'Bound Player', bp_start: 11, bp_end: 30 }) },
  }, toolContext);
  check('text BP range uses the requested ranks instead of defaulting to the first ten', () => {
    assert.equal(range.ok, true, range.error);
    assert.ok(range.content.includes('BP11-30') && range.content.includes('BID 10011') && range.content.includes('BID 10030'));
    assert.ok(!range.content.includes('BID 10001 '));
  });
  bridgeMode = 'image';
  for (const [args, expected] of [
    [{ ...map, mods: 'hdda' }, '!score Bound Player #10011 +HDDA'],
    [{ ...map, mods: '+DT' }, '!score Bound Player #10011 +DT'],
    [{ ...map, mods: 'NM' }, '!score Bound Player #10011 +NM'],
    [map, '!score Bound Player #10011'],
    [{ source: 'recent_play' }, '!re Bound Player'],
    [{ source: 'recent_pass' }, '!pr Bound Player'],
  ]) {
    const result = await card(args);
    check('Kanon receives ' + expected, () => {
      assert.equal(result.ok, true, result.error);
      assert.equal(bridgeEvents.at(-1).raw_message, expected);
      assert.deepEqual(result.images, ['[CQ:image,file=https://fixture.invalid/score.png]']);
    });
  }
  bridgeMode = 'drop';
  for (const [args, expected] of [
    [{ ...map, mods: 'HDDA' }, ['DA', 'HD']],
    [{ ...map, mods: 'DT' }, ['DT']],
    [map, []],
    [{ ...map, beatmap_id: 10013, mods: 'NM' }, ['NM']],
  ]) {
    const start = requests.length;
    const result = await card(args);
    check('fallback keeps ' + (args.mods || 'unrestricted') + ' filter and renders the requested map', () => {
      assert.equal(result.ok, true, result.content);
      const scores = requests.slice(start).filter(r => r.url.pathname.includes('/scores/users/'));
      assert.equal(scores.length, 1);
      assert.equal(scores[0].url.pathname, '/api/v2/beatmaps/' + args.beatmap_id + '/scores/users/707');
      assert.deepEqual(scores[0].url.searchParams.getAll('mods[]'), expected);
      assert.ok(result.content.includes('BID ' + args.beatmap_id));
      verifyImage(result.images);
    });
  }
  const wrong = await card({ ...map, beatmap_id: 10012, mods: 'HD' });
  check('a mismatched fallback result cannot be delivered as a matching score', () => {
    assert.equal(wrong.ok, false);
    assert.equal(wrong.final, true);
    assert.ok(wrong.content.includes('无法确认') && wrong.content.includes('+HD'));
  });
  const call={id:'fixture-tool',type:'function',function:{name:'query_osu',arguments:JSON.stringify({capability:'score_image',username:'Bound Player',source:'recent_pass'})}};
  // Inject a terminal error through a fresh user (avoids prior recent cache).
  const tool=await executeToolCall({...call,function:{...call.function,arguments:JSON.stringify({capability:'score_image',username:'Bound Player',source:'beatmap_score',beatmap_id:99999})}},toolContext);
  check('tool retains failure image and terminal metadata',()=>{assert.equal(tool.ok,false);assert.equal(tool.final,true);assert.equal(tool.metadata.renderer,'wuxin_card');verifyImage(tool.images);});
  const required={toolName:'query_osu',args:{capability:'score_image',username:'Bound Player',source:'beatmap_score',beatmap_id:99999}};
  const loop=await runToolLoop(async()=>{throw Error('Failure must not call LLM');},{...toolContext,messages:[],tools:[],requiredTool:required,deliverDirectContent:true});
  const verifyFailure = result => {
    verifyImage(result.images);
    assert.equal(result.directContent, '');
    assert.equal(result.notice?.kind, 'tool_status');
    assert.match(result.notice.facts, /没有 BID 99999/);
  };
  check('terminal tool-loop failure hands the image and facts to the reply handler',()=>{assert.equal(loop.toolCallsMade,1);verifyFailure(loop);});
  let modelCalls=0,toolCalls=0;
  const planned=await runToolLoop(async()=>{
    modelCalls++;assert.equal(modelCalls,1,'No follow-up generation after a terminal failure');
    return {text:'',usage:{},raw:{choices:[{message:{content:'',tool_calls:[call]},finish_reason:'tool_calls'}]}};
  },{...toolContext,messages:[],tools:[{type:'function',function:{name:'query_osu',description:'fixture',parameters:{type:'object',properties:{}}}}],
    evidenceRequirement:required,executeToolCallFn:async()=>{toolCalls++;return tool;}});
  check('model-selected failure delivers image without evidence retry',()=>{assert.equal(toolCalls,1);assert.equal(modelCalls,1);verifyFailure(planned);});
  console.log(`PASS ${checks} real-routing/transport/render checks`);
  {
  const {updateDb}=await import('../server/store.ts');
  const base='http://api.test';
  const {processIncoming}=await import('../server/bot.ts');
  const {waitForBackgroundTasks}=await import('../server/backgroundTasks.ts');
  updateDb(db=>{
    Object.assign(db.settings,{
      selfQq:'90002',ownerQq:'90001',llmEnabled:true,globalPaused:false,
      tokenSavingMode:false,memoryEnabled:false,presenceEnabled:false,socialV2Enabled:false,
      pippiProgressReplies:false,levelUpNotifyEnabled:false,thinkingNoticeMode:'off',
      osuSearchEnabled:false,visionMode:'off',agentRuntimeMode:'model_first',
      model:'fixture',llmProvider:'openai-compatible',apiKey:'fixture',apiBaseUrl:base+'/v1',
      botRegistry:{bots:[{id:'yumu',name:'fixture',description:'fixture',qq:'',channel:'internal',enabled:true,commands:[]}]}
    });
    db.groups=[{groupId:'81001',enabled:true,mode:'mention',cooldownSec:0,maxPerHour:500,randomImageEnabled:false}];
    db.osuBindings={};db.messages=[];
  });
  const {beginOutboundMessage,finishOutboundMessage}=await import('../server/messageFacts.ts');
  const fixtureFetch=globalThis.fetch;
  let rounds=[],tools=[],modelErrors=[],timeline=[];
  globalThis.fetch=async(input,init)=>{
    const url=new URL(input.url||input);
    if(url.pathname!=='/v1/chat/completions')return fixtureFetch(input,init);
    const req=JSON.parse(init.body);
    const next=rounds.shift(); timeline.push(next?.[0]||'final');
    const offered=(req.tools||[]).map(t=>t.function.name);
    const name=next?.[0];
    if(name&&!offered.includes(name))modelErrors.push('not offered: '+name);
    const res=name?{role:'assistant',content:'',tool_calls:[{id:'test'+tools.length,type:'function',function:{name,arguments:JSON.stringify(next[1])}}]}:{role:'assistant',content:'看好了。'};
    tools.push(name||'final');
    return Response.json({id:'fixture',model:'fixture',choices:[{index:0,finish_reason:name?'tool_calls':'stop',message:res}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}});
  };
  async function turn(id,plan,question){
    rounds=plan;tools=[];timeline=[];
    const sent=[];
    const result=await processIncoming({source:'gui',type:'group',messageId:id,groupId:'81001',userId:'91001',nickname:'Unbound',text:'[CQ:at,qq=90002] '+question,atTargets:['90002'],images:[],raw:{}},
    async(_e,text,opts)=>{timeline.push(String(text).includes('[CQ:image')?'image':'text');sent.push(String(text));const key=beginOutboundMessage(readDb(),_e,text,opts);const mid=id+'-'+sent.length;finishOutboundMessage(key,'confirmed_success',mid);return {outcome:'confirmed_success',messageId:mid}});
    await waitForBackgroundTasks(4000);
    console.log('chat fixture',id,'replied',result.replied,'calls',tools.join(','),'bubbles',sent.length,'images',sent.filter(s=>s.includes('[CQ:image')).length,'errors',modelErrors);
    assert.deepEqual(modelErrors,[]);
    assert.equal(rounds.length,0);
    assert.equal(result.replied,true);
    return sent.join('\n');
  }
  bridgeMode='image';
  const before=bridgeEvents.length;
  const q={username:'Bound Player'};
  const plan=[
    ['osu_get_best_scores',{...q,bp_start:1,bp_end:5}],
    ['osu_send_score_card',{...q,beatmap_id:10011}],
    ['osu_send_score_card',{...q,source:'beatmap_score',beatmap_id:10011,mods:'HD'}]
  ];
  const payload=await turn('chat-card-retry',plan,'查一下 Bound Player 的前五，然后发一下他在 10011 的 HD 成绩卡。');
  assert.ok(payload.includes('[CQ:image'));
  const audit=readDb().toolCallLogs.filter(r=>r.messageId==='chat-card-retry');
  console.log('card audit',audit.map(r=>[r.capability,r.ok]));
  assert.deepEqual(audit.map(r=>[r.capability,r.ok]),[['bp_range',true],['score_image',false],['score_image',true]]);
  assert.deepEqual(bridgeEvents.slice(before).map(r=>r.raw_message),['!score Bound Player #10011 +HD']);
  console.log('PASS end-to-end corrected card after missing source; exactly one correct bridge request');
  const scores=['osu_get_best_scores',{...q,bp_start:1,bp_end:5}];
  const card=(delivery)=>['osu_send_score_card',{...q,source:'beatmap_score',beatmap_id:10011,mods:'HD',delivery}];
  await turn('chat-card-now',[scores,card('now'),card('with_reply')],'先发 HD 成绩卡，再点评。');
  assert.deepEqual(timeline,[scores[0],card()[0],'image',card()[0],'final','text']);
  await turn('chat-card-only',[scores,card('only')],'只发 HD 成绩卡。');
  assert.deepEqual(timeline,[scores[0],card()[0],'image']);
  assert.equal(readDb().messages.filter(m=>m.role==='assistant' && m.triggerMessageId==='chat-card-only' && m.deliveryOutcome==='confirmed_success').length,1);
  console.log('PASS card arrives before commentary, duplicate delivery suppressed, card-only stops after receipt');
  globalThis.fetch=fixtureFetch;

  }
} finally {
  globalThis.fetch=realFetch;
  await closeBrowser?.();
  for(const client of wss.clients)client.terminate();
  await new Promise(resolve=>wss.close(resolve));
  cleanupTestDir(dataDir);
}
