import { conversationPlan } from './bot.js';
import { runtimeCapabilities } from './bot/introspection.js';
import { participationStatus } from './bot/social/policy.js';
import { activeModelName } from './modelConfig.js';
import { tracesForConsole, secretKey, safeString } from './requestTrace.js';
import { listPromptCalls } from './promptStudio.js';
import { findMessageFact, resolveLocalQuote } from './messageFacts.js';
import { agentToolNameForCapability } from './bots/agentToolContracts.js';
import { isLlmEnabled } from './llmPolicy.js';
import { usesDeepSeekApi } from './bot/pippiDraw.js';

// Keep model outputs, tool evidence and delivery receipts separate. Internal
// reasoning and image bytes are never needed in the console timeline.
export function consoleValue(value: unknown) {
  const copy = JSON.parse(JSON.stringify(value ?? null, (key, v) => {
    if (secretKey.test(key)) return '[REDACTED]';
    if (['reasoning','reasoning_content','thinking','encrypted_content','raw','signature'].includes(key)) return undefined;
    if (typeof v === 'string') {
      const cleaned = v.replace(/(?:data:image\/[^;,]+;base64,|base64:\/\/)[A-Za-z0-9+/=]+/gi, '[图片]');
      return safeString(cleaned, 64000) + (cleaned.length > 64000 ? '…[已截断]' : '');
    }
    return v;
  }));
  return copy;
}

export function roomEvent(db: any, input: any) {
  const groupId = String(input.groupId || db.groups[0]?.groupId || '');
  const type: 'private'|'group' = groupId === 'private' ? 'private' : 'group';
  const userId = String(input.userId || (type === 'private' ? db.settings.ownerQq : 'sandbox-user'));
  const group = db.groups.find(g => String(g.groupId) === groupId);
  if (type === 'private' && (!userId || userId !== String(db.settings.ownerQq))) throw new Error('私聊只允许选择当前 Owner');
  if (type === 'group' && !group) throw new Error('请先选择一个已有群聊');
  const member = db.users.find(u => String(u.groupId) === groupId && String(u.userId) === userId);
  const atTargets = type==='group' && (input.atBot || input.atTargets?.includes(db.settings.selfQq)) ? [String(db.settings.selfQq)] : [];
  return { source:'onebot', type, groupId, userId, accountId:String(db.settings.selfQq || ''),
    nickname:String(input.nickname || member?.nickname || userId), atTargets, messageId:'', images:[] as any[],
    text:String(input.text || ''), replyMessageId:String(input.replyMessageId || ''), raw:{} };
}

export function capabilityReport(current: any, input: any) {
  // Project the selected conversation without changing the live provider,
  // permissions, global switch or credentials. No inference is dispatched.
  const settings={...current.settings};
  if(input.model)settings[settings.llmProvider==='codex-app-server'?'codexModel':'model']=String(input.model).slice(0,160);
  if(['on','off'].includes(input.saving))settings.tokenSavingMode=input.saving==='on';
  const groups=current.groups.map(g=>String(g.groupId)===String(input.groupId)
    && ['silent','osu','mention','light','natural'].includes(input.mode)?{...g,mode:input.mode}:g);
  const db={...current,settings,groups};
  const event = roomEvent(db, input);
  const group = db.groups.find(g => String(g.groupId) === event.groupId);
  const policy = db.users.find(u => String(u.groupId) === event.groupId && String(u.userId) === event.userId);
  const participation = event.type === 'private' ? {mode:'private',reason:''} : participationStatus(db, group);
  const disabled = policy?.policy === 'blocked' ? '成员已屏蔽' : db.settings.globalPaused ? '全局暂停中'
    : !isLlmEnabled(db) ? '全局 LLM 已关闭' : ['silent','osu'].includes(participation.mode)
      ? '当前群模式不进入模型聊天' : '';
  const plan = conversationPlan(db, event, true);
  const tool = (entry: any) => ({name:entry.function.name,description:entry.function.description,parameters:entry.function.parameters});
  const first = disabled ? [] : plan.toolsForTurn.map(tool);
  const images = disabled ? [] : plan.imageTools.map(tool);
  const names = new Set([...first,...images].map(t=>t.name));
  const items = runtimeCapabilities(db,event).map(row => {
    const osu = row.id.startsWith('tool.');
    const name = osu && plan.modelFirstRuntime ? agentToolNameForCapability(row.entry as any) : osu ? 'query_osu' : row.entry;
    const available = osu ? names.has(name) && (plan.modelFirstRuntime || !row.entry.endsWith('_image')) : row.state === 'available';
    const state = osu ? available ? 'available' : 'disabled'
      : disabled && row.kind==='conversation' ? 'disabled' : row.state;
    const reason = state==='needs_permission' ? row.permission || '当前身份权限不足'
      : state==='needs_binding' ? '需要绑定账号' : state!=='disabled' ? row.permission || ''
      : osu || row.id==='feature.osu_search' ? disabled || (plan.savingMode ? '节能对话暂停该工具' : '当前配置未提供该工具')
      : row.id==='feature.drawing' && usesDeepSeekApi(db) ? '当前 DeepSeek 通道不提供生图'
      : row.kind==='conversation' && disabled ? disabled
      : row.id==='feature.autonomous_reading' && plan.savingMode ? '节能模式暂停自主阅读'
      : row.id==='feature.drawing' ? '需要在允许聊天的群中开启生图'
      : row.id==='feature.random_image' ? '检查本群的随机图片开关和图库'
      : row.kind==='command' ? '当前会话或对应指令入口已关闭'
      : '当前开关、群模式或服务条件不满足';
    const last = osu ? [...(db.toolCallLogs || [])].reverse().find(x=>x.capability===row.entry && String(x.groupId)===event.groupId) : null;
    return {...row,entry:name,state,reason,last:last?{ok:last.ok,at:last.createdAt}:null};
  });
  return consoleValue({ok:true,first,images,items,disabled,participation,saving:plan.savingMode,
    runtime:plan.agentRuntimeMode, model:activeModelName(db.settings), provider:db.settings.llmProvider});
}

const stamp = (v: any) => Number.isFinite(Date.parse(v)) ? Date.parse(v) : 0;
const ident = (v: any) => String(v || '');
const snippet = (v: any) => String(v || '').slice(0,220);
function visible(db: any, row: any) {
  return (!row.accountId || String(row.accountId)===String(db.settings.selfQq)) &&
    (row.type!=='private' || String(row.peerId || (row.role==='assistant'?row.replyToUserId:row.userId))===String(db.settings.ownerQq));
}

export function agentRuns(db: any, query: any) {
  const selected=String(query.id||'');
  const traces = tracesForConsole(selected) as any[];
  const rows = new Map<string,any>();
  const get = (id:string, data:any) => {
    if (!rows.has(id)) rows.set(id,{id,groupId:ident(data.groupId),userId:ident(data.userId),nickname:data.nickname||'',
      at:data.startedAt||data.createdAt,messageId:ident(data.messageId),status:'history',text:'',replies:[],tools:[],calls:[]});
    return rows.get(id);
  };
  for (const m of db.messages || []) {
    if (!visible(db,m) || m.role!=='user') continue;
    if(selected && (m.requestId||'message:'+m.id)!==selected)continue;
    const row = get(m.requestId || 'message:'+m.id,m);
    Object.assign(row,{messageId:ident(m.sourceMessageId||m.messageId),text:m.content,historyId:m.id,replyMessageId:m.replyMessageId||'',atBot:(m.atTargets||[]).map(String).includes(String(db.settings.selfQq))});
  }
  for (const t of traces) {
    if (t.accountId && t.accountId!==String(db.settings.selfQq)) continue;
    if (t.messageType==='private' && t.userId!==String(db.settings.ownerQq)) continue;
    const row=get(t.id,t);
    row.at=t.startedAt; row.status=t.status; row.trace=t;
    const end=t.events.findLast(e=>e.name==='request_completed'||e.name==='request_failed');
    row.reason=end?.data?.reason||end?.data?.error||'';
    row.replied=end?.data?.replied;
    row.elapsedMs=t.finishedAt?Math.max(0,stamp(t.finishedAt)-stamp(t.startedAt)):null;
  }
  for(const m of db.messages || []) {
    if(m.role!=='assistant'||!visible(db,m))continue;
    if(selected && (m.requestId||'out:'+m.id)!==selected)continue;
    const row=get(m.requestId || 'out:'+m.id,{...m,userId:m.replyToUserId||'',messageId:m.triggerMessageId});
    row.replies.push(m);
  }
  for(const d of db.decisions || []) {
    const row=rows.get(d.requestId);
    if(row && !row.reason) row.reason=d.reason;
  }
  for(const t of db.toolCallLogs || []) {
    const row=rows.get('qq:'+t.groupId+':'+t.messageId);
    if(row && String(row.userId)===String(t.userId))row.tools.push(t);
  }
  for(const u of db.usageEvents || []) if(u.kind==='llm-call') rows.get(u.requestId)?.calls.push(u);
  const list = [...rows.values()].sort((a,b)=>stamp(b.at)-stamp(a.at));
  const describe = (r:any) => {
    const receipts=r.trace?.events.filter(e=>e.name==='bubble_receipt')||[];
    const first=r.replies.find(m=>m.deliveryOutcome==='confirmed_success'&&!['notice','random_image'].includes(m.originModule));
    const firstAt=first?.confirmedAt||receipts.find(e=>e.status==='confirmed_success'&&!['notice','random_image'].includes(e.data?.module))?.at;
    const calls=r.calls, toolCount=r.trace?.events.filter(e=>e.name==='tool_call_started').length||r.tools.length;
    const partial=r.replies.some(m=>m.deliveryOutcome==='confirmed_success') &&
      (r.replies.some(m=>m.deliveryOutcome && m.deliveryOutcome!=='confirmed_success')
        || r.trace?.events.some(e=>e.name==='partial_delivery'));
    const status=r.status==='active'?'active':partial?'partial':r.status==='failed'?'failed':
      r.replies.some(m=>m.deliveryOutcome==='confirmed_failure')?'failed':
      r.replies.some(m=>m.deliveryOutcome==='confirmed_success')?'sent':
      r.replied===false?'silent':r.replies.length?'unconfirmed':r.status;
    return {id:r.id,groupId:r.groupId,userId:r.userId,nickname:r.nickname,messageId:r.messageId,historyId:r.historyId,
      at:r.at,status,text:snippet(r.text || r.replies[0]?.content),reason:snippet(r.reason),live:Boolean(r.trace),
      firstMs:firstAt?Math.max(0,stamp(firstAt)-stamp(r.at)):null,elapsedMs:r.elapsedMs??null,toolCount,
      modelCalls:calls.length,tokens:calls.reduce((sum,c)=>sum+Number(c.totalTokens||0),0),model:calls.at(-1)?.model||''};
  };
  if(query.id){
    const r=rows.get(String(query.id));
    if(!r)throw new Error('这轮记录已过期或不属于当前账号');
    const event={type:r.groupId==='private'?'private':'group',groupId:r.groupId,userId:r.userId,replyMessageId:r.replyMessageId};
    const scope=event.type==='private'?'private:'+r.userId:'group:'+r.groupId;
    const related=(v:any)=>v.scope===scope && v.messageIds?.includes(r.messageId);
    const replies=r.replies.map(m=>{
      const full=m.sourceMessageId?findMessageFact(db,event,m.sourceMessageId):m;
      return {id:m.sourceMessageId,text:m.content,at:m.confirmedAt||m.createdAt,outcome:m.deliveryOutcome,module:m.originModule,
        source:full?.messageSource,delivery:full?.deliveryFacts,images:m.mediaImageCount||0};
    });
    return consoleValue({ok:true,...describe(r),text:r.text,atBot:r.atBot,replyMessageId:r.replyMessageId,
      quote:r.replyMessageId?resolveLocalQuote(db,event):null,replies,events:r.trace?.events||[],tools:r.tools,
      calls:r.calls.map(({purpose,model,durationMs,totalTokens,status})=>({purpose,model,durationMs,totalTokens,status})),
      prompts:listPromptCalls(32).filter((p:any)=>p.requestId===r.id),
      social:(db.socialV2?.decisions||[]).filter(related),changes:(db.socialV2?.transitions||[]).filter(related),
      experiences:(db.socialV2?.self?.experiences||[]).filter(e=>e.scope===scope&&e.sources.some(s=>s.id===r.messageId))});
  }
  const q=String(query.q||'').trim().toLowerCase(),offset=Math.max(0,Number(query.offset)||0);
  const filtered=list.filter(r=>(!query.groupId||r.groupId===query.groupId)&&(!query.userId||r.userId===query.userId)
    &&(!q||[r.text,r.reason,r.nickname,r.userId,r.messageId,...r.replies.map(m=>m.content)].some(v=>String(v||'').toLowerCase().includes(q)))
    &&(!query.status||describe(r).status===query.status));
  return {ok:true,total:filtered.length,items:filtered.slice(offset,offset+50).map(r=>consoleValue(describe(r)))};
}
