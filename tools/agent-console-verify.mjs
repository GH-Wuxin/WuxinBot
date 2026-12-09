import assert from 'node:assert/strict';
import http from 'node:http';
import {createTestDataDir,assertNotProduction,cleanupTestDir} from './test-isolation.mjs';
const dir=createTestDataDir('pippi-console');
assertNotProduction(dir);process.env.DATA_DIR=dir;
const requests=[];
const host=http.createServer(async(req,res)=>{
  let body='';for await(const chunk of req)body+=chunk;
  const input=JSON.parse(body);requests.push(input);
  const answer={role:'assistant',content:'沙盒回复'+requests.length};
  if(JSON.stringify(input.messages).includes('CHECK_TOOL')&&!input.messages.some(m=>m.role==='tool')){
    answer.content='';
    answer.tool_calls=[{id:'inspect',type:'function',function:{name:'inspect_capabilities',arguments:'{}'}}];
  }
  res.setHeader('content-type','application/json');
  res.end(JSON.stringify({id:'test',model:'mock',choices:[{message:answer,finish_reason:answer.tool_calls?'tool_calls':'stop'}],
    usage:{prompt_tokens:20,completion_tokens:5,total_tokens:25}}));
});
await new Promise(r=>host.listen(0,'127.0.0.1',r));
try{
  const {ensureStore,readDb,updateDb}=await import('../server/store.ts');
  const {runSandboxPreview,clearSandbox}=await import('../server/sandboxPreview.ts');
  const {agentRuns,capabilityReport}=await import('../server/agentConsole.ts');
  ensureStore();updateDb(d=>{
    Object.assign(d.settings,{selfQq:'99',ownerQq:'1',llmEnabled:true,globalPaused:false,
      tokenSavingMode:false,socialV2Enabled:false,levelUpNotifyEnabled:false,presenceEnabled:false,
      memoryEnabled:false,visionMode:'off',thinkingNoticeMode:'off',pippiProgressReplies:false,
      apiBaseUrl:'http://127.0.0.1:'+host.address().port+'/v1',apiKey:'fixture-secret',model:'fixture',
      llmProvider:'openai-compatible',osuSearchEnabled:false,personalityPrompt:'ORIGINAL_PERSONA'});
    d.groups=['11','22'].map(groupId=>({groupId,mode:'mention',enabled:true,cooldownSec:0,maxPerHour:100}));
    d.users=[];d.messages=['11','22'].map(groupId=>({accountId:'99',groupId,userId:'2',type:'group',role:'user',
      sourceMessageId:groupId+'-msg',requestId:'qq:'+groupId+':'+groupId+'-msg',id:groupId,createdAt:new Date().toISOString(),content:'ONLY_ROOM_'+groupId,inContext:true}));
  });
  const body={groupId:'11',userId:'2',atBot:true,text:'CHECK_TOOL',personality:'TEMP_PERSONA'};
  const original=JSON.stringify({messages:readDb().messages,settings:readDb().settings,people:readDb().socialV2.people});
  const preview=await runSandboxPreview(body);
  assert.ok(preview.preview&&preview.promptPreview.includes('TEMP_PERSONA'));
  assert.equal(requests.length,0);
  assert.ok(capabilityReport(readDb(),body).first.some(t=>t.name==='inspect_capabilities'));
  const first=await runSandboxPreview({...body,callLlm:true});
  assert.equal(first.sent.length,1,JSON.stringify(first.decision));
  assert.ok(first.run.events.some(e=>e.name==='tool_call_completed'));
  assert.ok(first.run.prompts.length>=2);
  assert.ok(!JSON.stringify(first).includes('fixture-secret'));
  assert.ok(!JSON.stringify(requests).includes('ONLY_ROOM_22'));
  const next={...body,callLlm:true,text:'引用上一条',sessionId:first.sessionId,replyMessageId:first.sent[0].messageId};
  const second=await runSandboxPreview(next);
  assert.ok(second.sent.length);
  assert.ok(JSON.stringify(requests.at(-1).messages).includes('沙盒回复'));
  assert.equal(JSON.stringify(requests.at(-1).messages).split('语句结尾多加语气词，尽量不要使用动词结尾').length-1,1);
  const fork=await runSandboxPreview({...next,forkFrom:second.messageId,personality:'REVISED'});
  assert.notEqual(fork.sessionId,first.sessionId);
  const replay=JSON.stringify(requests.at(-1).messages);
  assert.ok(replay.includes('REVISED')&&replay.includes(first.sent[0].text));
  assert.ok(!replay.includes(second.sent[0].text),'comparison must exclude the previous answer');
  clearSandbox(fork.sessionId);
  await assert.rejects(runSandboxPreview({...next,forkFrom:first.messageId}));
  assert.ok(capabilityReport(readDb(),body).items.length>40,'all capabilities survive redaction');
  const projected=capabilityReport(readDb(),{...body,mode:'osu',saving:'on',model:'preview-model'});
  assert.equal(projected.model,'preview-model');
  assert.equal(projected.saving,true);
  assert.equal(projected.first.length,0);
  assert.equal(readDb().groups[0].mode,'mention');
  assert.equal(JSON.stringify({messages:readDb().messages,settings:readDb().settings,people:readDb().socialV2.people}),original);
  assert.equal(readDb().usageEvents.filter(e=>e.purpose?.startsWith('sandbox/')).length,requests.length);
  await assert.rejects(runSandboxPreview({...next,groupId:'22'}));
  await assert.rejects(runSandboxPreview({...body,replyMessageId:'22-msg'}));
  const command=await runSandboxPreview({...body,text:'/w pause',callLlm:true,userId:'1'});
  assert.equal(command.sent.length,0);assert.equal(readDb().settings.globalPaused,false);
  clearSandbox(command.sessionId);
  assert.equal(agentRuns(readDb(),{groupId:'11'}).total,1);
  updateDb(d=>{d.settings.llmEnabled=false});
  assert.equal(capabilityReport(readDb(),body).first.length,0);
  assert.equal(capabilityReport(readDb(),{...body,saving:'off',mode:'natural'}).first.length,0);
  await assert.rejects(runSandboxPreview({...body,callLlm:true}));
  updateDb(d=>{d.settings.llmEnabled=true});
  await assert.rejects(runSandboxPreview(next));
  console.log('PASS shared chat sandbox, real tool loop, temporary persona, quoted follow-up, receipt, redaction, isolation, accounting and revocation');
}finally{
  host.closeAllConnections();await new Promise(r=>host.close(r));cleanupTestDir(dir);
}
