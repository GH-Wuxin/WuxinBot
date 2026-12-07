import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { readDb } from './store.js';
import { initialDb } from './store/defaults.js';
import { recordLlmInvocation } from './llmLedger.js';
import { llmRequestSignal } from './llmPolicy.js';
import { messageInConversation, resolveLocalQuote, findMessageFact } from './messageFacts.js';
import { buildPrompt } from './bot/prompt.js';
import { getUserPolicy } from './bot/gate.js';
import { decideReply } from './bot/inboundContext.js';
import { mentionsBot } from './bot/cleaning.js';
import { rewriteLegacyToolReferencesForV2, agentRuntimeModeFor } from './bots/agentToolContracts.js';
import { emptySocialState, socialScope } from './bot/social/state.js';
import { emptyPippiSelf, selfScopeVisible } from './bot/social/self.js';
import { blockedMember, onObservationPolicyChange } from './bot/observationPolicy.js';
import { visibleMood } from './bot/presence.js';
import { roomEvent, consoleValue } from './agentConsole.js';

interface Session {
  scope: string; user: string; account: string; access: string; expires: number;
  state?: any; busy?: AbortController;
  before?: { messageId: string; state: any; images: any[]; quote: string };
}
const sessions = new Map<string,Session>();
const ttl = 30 * 60_000;
export function clearSandbox(id: string) {
  const session=sessions.get(id);
  sessions.delete(id);
  session?.busy?.abort();
}
const sweep=setInterval(()=>{for(const [id,s] of sessions)if(!s.busy && s.expires<Date.now())clearSandbox(id);},60_000);
sweep.unref();

function accessKey(db:any, scope:string) {
  const group=scope.slice(scope.indexOf(':')+1);
  const room=db.groups.find(g=>String(g.groupId)===group);
  return JSON.stringify([db.settings.selfQq, db.settings.ownerQq, db.settings.llmEnabled,db.settings.globalPaused,
    db.settings.memoryEnabled,db.settings.socialV2Enabled,room?.enabled,room?.mode,
    db.users.filter(u=>String(u.groupId)===group&&u.policy==='blocked').map(u=>u.userId).sort()]);
}
onObservationPolicyChange(db=>{
  for(const [id,s] of sessions)if(s.access!==accessKey(db,s.scope))clearSandbox(id);
});

function initialConversation(db:any, event:any, body:any) {
  const group=String(event.groupId), account=String(db.settings.selfQq||''), scope=socialScope(event);
  const copy:any=structuredClone(initialDb);
  const isolated=body.isolated===true;
  const eligible=(m:any)=>m.accountId===account && messageInConversation(m,event,account)
    && !blockedMember(db,group,m.role==='assistant'?m.replyToUserId:m.userId);
  const room=db.groups.find(g=>String(g.groupId)===group);
  copy.groups=room?[structuredClone(room)]:[];
  copy.groupBotConfig={[group]:structuredClone(db.groupBotConfig?.[group]||{})};
  copy.users=structuredClone(db.users.filter(u=>String(u.groupId)===group && (!isolated||String(u.userId)===event.userId)));
  copy.botRegistry=structuredClone(db.botRegistry);
  copy.socialV2={...emptySocialState(),self:emptyPippiSelf()};
  if(isolated) {
    copy.users=copy.users.map(({groupId,userId,nickname,policy,allowCommands})=>({groupId,userId,nickname,policy,allowCommands}));
    return copy;
  }
  let history=db.messages.filter(eligible);
  if(body.historyId) {
    const i=history.findIndex(m=>m.id===body.historyId&&m.role==='user'&&String(m.userId)===event.userId);
    if(i<0)throw new Error('该条记录已过期或不属于所选会话和发言人');
    if (!event.replyMessageId) event.replyMessageId=history[i].replyMessageId || '';
    if (!event.images.length) event.images=history[i].media?.images||[];
    history=history.slice(0,i);
  }
  const visible=history.filter(m=>m.inContext!==false);
  const base=visible.slice(-200);
  const quoted=visible.find(m=>m.sourceMessageId===event.replyMessageId);
  if(quoted&&!base.includes(quoted))base.unshift(quoted);
  copy.messages=structuredClone(base.map(m=>m.role==='assistant'&&m.provenanceRef&&m.sourceMessageId
    ?findMessageFact(db,event,m.sourceMessageId)||m:m));
  const ids=new Set([event.userId,...base.map(m=>String(m.userId)),...copy.users.map(u=>String(u.userId))]);
  copy.osuBindings=structuredClone(Object.fromEntries(Object.entries(db.osuBindings||{}).filter(([id])=>ids.has(id))));
  copy.skillStore={records:structuredClone((db.skillStore?.records||[]).filter(r=>ids.has(String(r.userId))))};
  copy.groupProfiles=structuredClone((db.groupProfiles||[]).filter(p=>String(p.groupId)===group));
  copy.relationshipProfiles=structuredClone((db.relationshipProfiles||[]).filter(p=>String(p.groupId)===group));
  copy.memories=structuredClone((db.memories||[]).filter(m=>ids.has(String(m.userId))).map(m=>({
    userId:m.userId,enabled:m.enabled,importanceLevel:m.importanceLevel,profiles:(m.profiles||[]).filter(p=>p.accountId===account&&p.groupId===group),
  })));
  copy.ownerDirectives=structuredClone((db.ownerDirectives||[]).filter(d=>d.scope===scope));
  const social=db.socialV2 || {}, self=social.self || emptyPippiSelf();
  Object.assign(copy.socialV2,structuredClone({
    people:Object.fromEntries(Object.entries(social.people||{}).filter(([id])=>ids.has(id))),
    views:Object.fromEntries(Object.entries(social.views||{}).filter(([key])=>key.startsWith(scope+'/'))),
    decisions:(social.decisions||[]).filter(d=>d.scope===scope),
    transitions:(social.transitions||[]).filter(d=>d.scope===scope),
    self:{...self,focus:self.focus.filter(f=>selfScopeVisible(f.scope,scope)),experiences:self.experiences.filter(e=>selfScopeVisible(e.scope,scope)),
      mood:self.mood && selfScopeVisible(self.mood.scope,scope)?self.mood:null},
  }));
  if(self.mood&&!copy.socialV2.self.mood){
    const tone=visibleMood(db,scope).label;
    copy.socialV2.self.mood={scope:'public',label:tone,publicTone:tone,reason:'',evidenceIds:[],updatedAt:self.mood.updatedAt};
  }
  const presence=social.presence;
  if(presence?.version===2&&presence.account===account&&presence.groups[group]) {
    copy.socialV2.presence=structuredClone({...presence,groups:{[group]:presence.groups[group]}});
  }
  return copy;
}

function upload(value:unknown) {
  if (!value) return [];
  if(typeof value!=='string'||value.length>1_900_000||!/^data:image\/(png|jpeg|webp);base64,[a-zA-Z0-9+/]+=*$/.test(value)) {
    throw new Error('图片仅支持 PNG、JPEG、WebP，请压缩至 1.3 MB 以内');
  }
  return [{type:'image',url:value}];
}

async function runWorker(db:any,event:any,allowQueries:boolean,signal:AbortSignal) {
  signal.throwIfAborted();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wuxin-preview-'));
  let worker:Worker|undefined;
  try {
    worker=new Worker(new URL('./sandboxWorker.mjs',import.meta.url),{
      workerData:{wuxinSandbox:true,db,event,allowQueries},execArgv:[],
      env:{...process.env,DATA_DIR:dir,WUXIN_SANDBOX:'1',BRIDGE_OUTPUT_DIR:path.join(dir,'bridge')},
    });
    const running=worker;
    return await new Promise<any>((resolve,reject)=>{
      const cancel=()=>reject(new Error('沙盒已停止，未保留未完成的对话'));
      const timer=setTimeout(()=>reject(new Error('沙盒等待超时')),240_000);
      const clean=()=>{clearTimeout(timer);signal.removeEventListener('abort',cancel);};
      signal.addEventListener('abort',cancel,{once:true});
      running.on('message',msg=>{
        if(msg.kind==='usage'){recordLlmInvocation(msg.call);return;}
        if(msg.kind==='done')resolve(msg);
        else reject(new Error(String(msg.error||'沙盒未能完成')));
      });
      running.once('error',reject);
      running.once('exit',()=>{clean();reject(new Error('沙盒进程已结束'));});
      if(signal.aborted)cancel();
    });
  } finally {
    await worker?.terminate();
    if(path.dirname(dir)===path.resolve(os.tmpdir()) && path.basename(dir).startsWith('wuxin-preview-')) {
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
    }
  }
}

export async function runSandboxPreview(body:any={},signal?:AbortSignal) {
  const db=readDb(),event=roomEvent(db,body),scope=socialScope(event);
  if(!event.text.trim()&&!body.image)throw new Error('请输入消息或选择图片');
  if(blockedMember(db,event.groupId,event.userId))throw new Error('已屏蔽成员的消息不会进入沙盒');
  event.messageId='preview-'+crypto.randomUUID();
  event.images=upload(body.image);
  if(event.images.length&&!event.text)event.text='[图片]';
  const fork=String(body.forkFrom||'');
  const sessionId=String(!fork && body.sessionId || crypto.randomUUID());
  const existing=sessions.get(String(body.sessionId||''));
  if(body.sessionId && (!existing||existing.expires<Date.now()||existing.scope!==scope||existing.user!==event.userId
    || existing.account!==event.accountId||existing.access!==accessKey(db,scope)))throw new Error('会话已过期或范围变化，请新建沙盒');
  if(existing?.busy)throw new Error('本轮尚未结束');
  if(fork && existing?.before?.messageId!==fork)throw new Error('上一轮的起点已失效，请重新选择');
  const session:Session=(!fork && existing)||{scope,user:event.userId,account:event.accountId,access:accessKey(db,scope),expires:Date.now()+ttl};
  const checkpoint=fork?existing!.before:undefined;
  const prior=checkpoint?.state||session.state||initialConversation(db,event,body);
  if(checkpoint){
    event.images=structuredClone(checkpoint.images);
    event.replyMessageId=checkpoint.quote;
  }
  const preview=structuredClone(prior);
  preview.settings={...db.settings,oneBotAccessToken:'',oneBotHttpUrl:'',oneBotWsUrl:'',adminPassword:'',
    codexFallbackEnabled:false,thinkingNoticeMode:'off',levelUpNotifyEnabled:false,
    osuSearchEnabled:body.allowQueries===true && db.settings.osuSearchEnabled===true};
  if(body.model)preview.settings.model=String(body.model).trim();
  if(typeof body.personality==='string')preview.settings.personalityPrompt=body.personality;
  if(typeof body.saving==='boolean')preview.settings.tokenSavingMode=body.saving;
  const group=preview.groups[0]||{groupId:'private',name:'Owner 私聊',enabled:true,mode:'mention'};
  if(['natural','light','mention','silent','osu'].includes(body.groupMode))group.mode=body.groupMode;
  group.randomImageEnabled=false;
  if(body.memberPolicy && ['normal','whitelist','priority','muted','blocked','admin'].includes(body.memberPolicy)){
    const user=preview.users.find(u=>String(u.userId)===event.userId);
    if(user)user.policy=body.memberPolicy;
    else preview.users.push({groupId:event.groupId,userId:event.userId,nickname:event.nickname,policy:body.memberPolicy});
  }
  if(body.useMemory===false)preview.memories=[];
  if(body.useGroupProfile===false)preview.groupProfiles=[];
  if(body.useRelationship===false){preview.relationshipProfiles=[];preview.socialV2.people={};preview.socialV2.views={};}
  if(event.replyMessageId){
    const quote=resolveLocalQuote(preview,event);
    if(!quote)throw new Error('找不到本会话内可用的引用消息，请重新选择');
    Object.assign(event,{quotedMessage:quote});
  }
  const userPolicy=getUserPolicy(preview,event.groupId,event.userId);
  const context={group:group.name+' ('+group.mode+')',userPolicy:userPolicy.policy};
  if(!body.callLlm){
    const decision=event.type==='private'?{shouldReply:false,pendingAssessment:true,reason:'私聊仅预览上下文'}
      :await decideReply({db:preview,group,userPolicy,text:event.text,userId:event.userId,
        mentioned:!!event.atTargets.length||mentionsBot(event.text,preview.settings)||Boolean((event as any).quotedMessage?.isSelf)});
    const messages=buildPrompt(preview,group,event,userPolicy,{
      formatBuiltin:agentRuntimeModeFor(preview)==='model_first'?rewriteLegacyToolReferencesForV2:undefined,
    });
    return {ok:true,preview:true,context,decision,blocked:!decision.shouldReply&&!decision.pendingAssessment,
      promptPreview:JSON.stringify(consoleValue(messages),null,2)};
  }
  if(db.settings.globalPaused)throw new Error('机器人已全局暂停');
  if(db.settings.llmProvider==='codex-app-server')throw new Error('沙盒不启动可操作本机的 Codex 会话');
  if(!sessions.has(sessionId) && sessions.size>=12) {
    const idle=[...sessions].find(([,s])=>!s.busy);
    if(!idle)throw new Error('沙盒均在运行，请稍后再试');
    clearSandbox(idle[0]);
  }
  const controller=new AbortController();
  const active=llmRequestSignal(db,signal?AbortSignal.any([signal,controller.signal]):controller.signal);
  session.busy=controller;sessions.set(sessionId,session);
  try {
    const result=await runWorker(preview,event,body.allowQueries===true,active);
    active.throwIfAborted();
    // One pre-turn snapshot suffices for repeated comparisons. It contains
    // the original quote and history, never provider credentials.
    session.before={messageId:event.messageId,state:{...prior,settings:{}},images:event.images,quote:event.replyMessageId};
    session.state=result.state;session.expires=Date.now()+ttl;
    return {ok:true,context,sessionId,expires:session.expires,...result.view};
  } finally {
    session.busy=undefined;
    if(!session.state)sessions.delete(sessionId);
  }
}
