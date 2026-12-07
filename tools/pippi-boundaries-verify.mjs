import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { createTestDataDir, assertNotProduction, cleanupTestDir } from './test-isolation.mjs';
const dir=createTestDataDir('pippi-boundaries');
assertNotProduction(dir);
process.env.DATA_DIR=dir;
const {ensureStore,readDb,updateDb}=await import('../server/store.ts');
const {observeMessage,flushPresence,reflectPresence,presencePromptBlock,presenceSnapshot,resetPresenceRuntime}=await import('../server/bot/presence.ts');
const {emptySocialState,normalizeSocialState}=await import('../server/bot/social/state.ts');
const {assessmentBudgetReason}=await import('../server/bot/social/policy.ts');
const {buildPrompt}=await import('../server/bot/prompt.ts');
const {buildPippiOverview}=await import('../server/bot/pippiOverview.ts');
ensureStore();
after(()=>{resetPresenceRuntime();cleanupTestDir(dir)});
function seed(){
  resetPresenceRuntime();
  updateDb(db=>{
    db.socialV2=emptySocialState(); db.messages=[];db.decisions=[];
    db.groups=['11','22'].map(groupId=>({groupId,enabled:true,mode:'natural',cooldownSec:0,maxPerHour:100}));
    db.users=[{groupId:'22',userId:'33',policy:'blocked'}];
    Object.assign(db.settings,{ownerQq:'10',selfQq:'99',llmEnabled:true,presenceEnabled:true,socialV2Enabled:true,globalPaused:false,tokenSavingMode:false});
    normalizeSocialState(db);
  });
}
const event=(groupId,id,userId='44')=>({source:'onebot',type:'group',groupId,messageId:id,userId,nickname:'fixture',text:id,images:[],atTargets:[]});
const observe=e=>observeMessage(e,{schedule:false});
const observation=id=>({text:JSON.stringify({observations:[{messageIds:[id],noticed:id,salience:1}]}),usage:{}});
const reflect=id=>({text:JSON.stringify({self:{focus:[id],mood:{label:id,reason:id,publicTone:'开心',evidenceIds:[id]}}}),usage:{}});
test('scope follows the original group through reflection, both reply modes and the console',async()=>{
  seed();const id='PRIVATE_A',b=event('22','PUBLIC_B');
  observe(event('11',id)); observe(b);
  await flushPresence('11',{invoke:async()=>observation(id)});
  await reflectPresence('11',{force:true,invoke:async()=>reflect(id)});
  let inputs=[];
  const invoke=async(_db,o)=>{inputs.push(o.messages);return observation('PUBLIC_B')};
  await flushPresence('22',{invoke});await reflectPresence('22',{force:true,invoke});
  assert.ok(presencePromptBlock(readDb(),event('11','new')).includes(id));
  assert.equal(inputs.length,2);
  assert.ok(!JSON.stringify(inputs).includes(id));
  for(const saving of [false,true]){
    updateDb(db=>{db.settings.tokenSavingMode=saving});
    const db=readDb();
    assert.ok(!JSON.stringify(buildPrompt(db,db.groups[1],b,{policy:'normal'})).includes(id));
    const overview=buildPippiOverview(db,{groupId:'22'});
    assert.ok(!JSON.stringify(overview).includes(id));
    assert.equal(overview.self.mood.label,'开心');
  }
});
test('blocked, disabled, stale and wrong-account messages never enter later observations',async()=>{
  seed(); observe(event('22','pre'));
  updateDb(db=>{db.settings.llmEnabled=false});
  observe(event('22','disabled'));
  updateDb(db=>{db.settings.llmEnabled=true});
  observe(event('22','blocked','33'));
  observe({...event('22','other'),raw:{self_id:'123'}});
  observe(event('22','allowed'));
  let ids=[];
  await flushPresence('22',{invoke:async(_db,o)=>{ids=JSON.parse(o.messages.at(-1).content).messages.map(m=>m.messageId);return observation('allowed')}});
  assert.deepEqual(ids,['allowed']);
  for(const change of ['switch','block','group']){
    seed();observe(event('11','late'));
    await flushPresence('11',{invoke:async()=>{
      if(change==='switch'){updateDb(d=>{d.settings.llmEnabled=false});updateDb(d=>{d.settings.llmEnabled=true})}
      if(change==='block'){updateDb(d=>{d.users.push({userId:'44',groupId:'11',policy:'blocked'})});updateDb(d=>{d.users=[]})}
      if(change==='group'){updateDb(d=>{d.groups[0].mode='osu'});updateDb(d=>{d.groups[0].mode='natural'})}
      return observation('late');
    }});
    assert.ok(!presencePromptBlock(readDb(),event('11','new')).includes('late'),change);
  }
});
test('message volume alone cannot change energy, interest or affinity',()=>{
  seed();
  for(let i=0;i<2100;i++)observe(event('11','m'+i));
  const snapshot=presenceSnapshot(readDb(),'11');
  assert.deepEqual([snapshot.self.energy,snapshot.self.interest],[60,50]);
  assert.equal(snapshot.groups['11'].peopleDetails[0].familiarity,0);
  assert.equal(Object.keys(readDb().socialV2.people).length,0);
});
test('unscoped legacy observations stay recoverable but cannot enter a prompt',()=>{
  seed();
  const old={version:1,self:{focus:['LEGACY_SECRET']},groups:{11:{noticing:['LEGACY_SECRET']}}};
  updateDb(d=>{d.socialV2.presence=old;normalizeSocialState(d);normalizeSocialState(d)});
  assert.deepEqual(readDb().socialV2.observationArchive.map(a=>a.value),[old]);
  resetPresenceRuntime();assert.ok(!JSON.stringify(presenceSnapshot(readDb())).includes('LEGACY_SECRET'));
});
test('one ambient pass does not block a fresh topic five minutes later',()=>{
  seed();const db=structuredClone(readDb());
  db.socialV2.decisions=[{stage:'assessment',phase:'initial',action:'pass',scope:'group:11',engagement:'ambient',createdAt:new Date(Date.now()-300000).toISOString()}];
  for(const saving of [true,false]){
    db.settings.tokenSavingMode=saving;db.settings.socialMaxAssessmentsPerHour=0;
    assert.equal(assessmentBudgetReason(db,event('11','next'),false),'');
    db.settings.socialMaxAssessmentsPerHour=1;
    assert.ok(assessmentBudgetReason(db,event('11','next'),false));
    assert.equal(assessmentBudgetReason(db,{...event('11','next'),socialDirect:true},false),'');
  }
});

test('switching identities never lends social records or old quotes to the other account',async()=>{
  seed();
  const {resolveLocalQuote}=await import('../server/messageFacts.ts');
  updateDb(d=>{
    d.groupProfiles=[{groupId:'11',summary:'ORIGINAL_GROUP'}];
    d.socialV2.observationArchive=[{value:'OLD_ACCOUNT'}];
    d.messages.push({id:'old',role:'user',type:'group',groupId:'11',userId:'44',sourceMessageId:'old',content:'old',createdAt:new Date().toISOString()});
  });
  const e={...event('11','new'),replyMessageId:'old'};
  assert.equal(resolveLocalQuote(readDb(),e).text,'old');
  updateDb(d=>{d.settings.selfQq='88'});
  assert.equal(resolveLocalQuote(readDb(),e),undefined);
  assert.ok(!JSON.stringify(readDb().socialV2).includes('OLD_ACCOUNT'));
  assert.equal(readDb().groupProfiles.length,0);
  updateDb(d=>{d.settings.selfQq='99'});
  assert.equal(readDb().groupProfiles[0].summary,'ORIGINAL_GROUP');
  assert.equal(readDb().socialV2.observationArchive.length,1);
  assert.equal(resolveLocalQuote(readDb(),e).text,'old');
  updateDb(d=>{d.messages.at(-1).modelExcluded=true});
  assert.equal(resolveLocalQuote(readDb(),e),undefined);
});

test('on-demand shared history cannot select another subject or retrieve a blocked member',async()=>{
  seed();
  const {conversationReferenceTools}=await import('../server/bot/referenceTools.ts');
  const e=event('11','new','44');
  const tool=conversationReferenceTools(readDb(),e).find(t=>t.tool.function.name==='read_shared_history');
  const call=args=>tool.execute(readDb(),{id:'sample',function:{arguments:JSON.stringify(args)}});
  assert.ok(call({}).ok);
  assert.equal(call({userId:'10'}).ok,false);
  updateDb(d=>{d.users.push({groupId:'11',userId:'44',policy:'blocked'})});
  assert.equal(call({}).ok,false);
});

test('a burst keeps the latest ambient trigger in each room, and all promises settle',async()=>{
  const {SocialCoordinator}=await import('../server/bot/social/coordinator.ts');
  const queue=new SocialCoordinator(10);
  let handled=0;
  const results=await Promise.all(Array.from({length:1000},(_,i)=>{
    const e=event(String(11+i%8),'turn-'+i,String(8000+i));
    return queue.submit(e,0,async merged=>{
      assert.equal(merged.userId,e.userId);
      assert.equal(merged.text,e.text);
      handled++;
      return {replied:false};
    },true);
  }));
  assert.equal(handled,8);
  assert.equal(results.filter(r=>r.merged).length,992);
  assert.equal(queue.size,0);
});
