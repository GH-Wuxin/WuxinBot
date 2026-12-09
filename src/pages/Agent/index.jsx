import React, { useEffect, useRef, useState } from 'react';
import { Activity, Bot, Boxes, ChevronRight, FlaskConical, ImagePlus, RefreshCw, RotateCcw, Send, Square, X } from 'lucide-react';
import { api } from '../../lib/api.js';
import { Button, Panel, Tabs, Tag, Stat, Empty, ErrorNote, Detail, Pager, Room, PeopleInput, RuntimeBadges, useResource, time, ms, count, origins, outcome, modes, stages, actions } from './shared.jsx';

const status={active:'处理中',sent:'已送达',partial:'部分送达',silent:'未回复',failed:'失败',completed:'已完成',history:'历史记录',unconfirmed:'待核对'};
const tones={active:'accent',sent:'ok',failed:'warn',available:'ok',disabled:'muted',automatic:'accent',needs_permission:'warn'};
const phase={INGRESS:'收到消息',NORMALIZE:'消息整理',GATE:'参与判断',ROUTER:'工具选择',PROMPT:'构建上下文',TOOL:'工具',MODEL:'模型',REPLY:'组织回复',SEND:'发送',COMPLETE:'结束',ERROR:'异常',KB:'知识库'};
const steps={onebot_message_received:'收到消息',reply_gate_decided:'检查参与条件',execution_path_selected:'本轮开放的工具',prompt_built:'组织上下文',model_call_started:'请求模型',model_call_completed:'模型返回',model_call_failed:'模型请求失败',tool_call_started:'开始调用',tool_call_completed:'工具返回',tool_call_failed:'工具失败',tool_phase_switched:'开放发图工具',tool_batch_parallel:'并行查询',tool_evidence_returned_to_model:'交给模型的结果',bubble_receipt:'消息回执',card_delivered:'已提前发送图片',request_completed:'本轮结束',request_failed:'本轮失败',social_reflection_committed:'后台关系整理',sandbox_command_skipped:'沙盒跳过外部指令'};
const roomName=(db,id)=>id==='private'?'Owner 私聊':db.groups.find(g=>String(g.groupId)===String(id))?.name||id;
steps.memory_update_committed='后台记忆整理';
steps.partial_delivery='部分消息已送达';
const states={available:'可用',disabled:'未开启',automatic:'自动运行',command_only:'指令',needs_permission:'权限不足',needs_binding:'需绑定',unknown:'待确认'};

function RunDetails({run,compact=false}){
  const [section,setSection]=useState('steps');
  if(!run)return <Empty>选择一条消息，查看本轮经过。</Empty>;
  const events=(run.events||[]).filter(e=>e.name!=='model_stream_progress');
  return <>
    <div className="pc-stats">
      <Stat label={compact?'首次模拟发送':'首条回复'} value={ms(run.firstMs)}/>
      <Stat label="前台完成" value={ms(run.elapsedMs)}/>
      <Stat label="模型 / 工具" value={run.live||run.modelCalls||run.toolCount?run.modelCalls+' / '+run.toolCount:'—'}/>
      <Stat label="已记录 Token" value={run.modelCalls?count(run.tokens):'—'}/>
    </div>
    {!compact&&<div className="pc-conversation">
      {run.quote&&<Detail label="引用的消息" value={run.quote}/>}
      {run.text&&<div className="pc-bubble"><small>{run.nickname||run.userId} · {time(run.at)}</small>{run.text}</div>}
      {(run.replies||[]).map((r,i)=><div className="pc-bubble pc-own" key={i}>
        <small>Pippi · {origins[r.module]||r.module||'消息'} · {outcome[r.outcome]||'无独立回执'} · {time(r.at)}</small>
        {r.text||'图片或附件'}{r.source&&<Detail label="来源、原因与接收对象" value={{source:r.source,delivery:r.delivery}}/>}
      </div>)}
    </div>}
    {run.reason&&<p className="pc-note">{run.reason}</p>}
    {!run.live&&<p className="pc-note">历史记录仅展示仍有依据的内容。完整步骤和提示词只在本机短期保留。</p>}
    <Tabs items={[[ 'steps','执行过程'],['prompts','模型输入'],['changes','关系与记忆']]} value={section} onChange={setSection}/>
    {section==='steps'&&<>
      <div className="pc-line">{events.map(e=><details key={e.id}>
        <summary><span className={'pc-dot '+(e.status==='error'||e.status==='failed'?'warn':'')}/>
          <small>+{ms(Math.max(0,Date.parse(e.at)-Date.parse(run.at)))}</small>
          <span>{steps[e.name]||phase[e.phase]||e.phase} {e.data?.toolName||''}</span>
          <small>{e.durationMs!=null?ms(e.durationMs):e.status}</small></summary>
        <pre>{JSON.stringify({event:e.name,...e.data},null,2)}</pre>
      </details>)}</div>
      {!events.length&&!run.tools?.length&&<Empty>没有留存详细步骤。</Empty>}
      {run.tools?.map(t=><Detail key={t.id} label={t.capability+' · '+(t.ok?'成功':'失败')+' · '+ms(t.latencyMs)} value={{args:t.args,error:t.error}}/>)}
      {run.calls?.map((c,i)=><Detail key={i} label={c.model+' · '+c.purpose+' · '+ms(c.durationMs)+' · '+count(c.totalTokens)+' Token'} value={c}/>)}
    </>}
    {section==='prompts'&&<>
      <p className="pc-note">显示实际提交的消息、工具与模型输出。密钥和图片内容会隐藏。仅在内存保留最近 32 次调用，重启后清空。私密审核和记忆整理不保存提示词。</p>
      {run.prompts?.map(p=><Detail key={p.id} label={p.moduleName+' · '+p.model+(p.truncated?' · 已截断':'')}>
        {p.truncationReasons?.map(t=><p key={t}>{t}</p>)}{p.messages?.map((m,i)=><Detail key={i} label={m.role+' · '+(i+1)} value={m.content??m}/>)}
        <Detail label="工具定义" value={p.tools}/><Detail label="模型输出" value={p.response}/>
      </Detail>)}
      {!run.prompts?.length&&<Empty>本轮没有可用的提示词快照。</Empty>}
    </>}
    {section==='changes'&&<>
      {run.social?.map(s=><Detail key={s.id} label={(stages[s.stage]||s.stage)+' · '+(actions[s.action]||s.action)+' · '+s.reason} value={s}/>)}
      {run.changes?.map(t=><Detail key={t.id} label={'关系变化 · '+t.reason} value={t}/>)}
      {run.experiences?.map(e=><Detail key={e.id} label={'经历 · '+e.fact} value={e}/>)}
      {!run.social?.length&&!run.changes?.length&&!run.experiences?.length&&<Empty>暂时没有能关联到这条消息的变化。后台任务可能仍在执行。</Empty>}
    </>}
  </>;
}

function Runs({db,initial,replay}){
  const [userId,member]=useState(initial.userId||''),[error,fail]=useState('');
  const [groupId,group]=useState(initial.groupId||''),[q,search]=useState(''),[filter,select]=useState(''),[offset,move]=useState(0);
  const [id,choose]=useState(initial.requestId||'');
  const list=useResource('/api/agent/runs?'+new URLSearchParams({groupId,userId,q,status:filter,offset}),5000);
  const active=id||list.data?.items?.[0]?.id;
  const detail=useResource(active?'/api/agent/runs?id='+encodeURIComponent(active):'',4000);
  const run=detail.data;
  const reset=()=>{move(0);choose('')};
  return <>
    <div className="pc-bar">
      <Room db={db} value={groupId} onChange={v=>{group(v);member('');reset()}} all includePrivate/>
      <input aria-label="按发言人筛选" placeholder="发言人 QQ" value={userId} onChange={e=>{member(e.target.value);reset()}}/>
      <input className="pc-grow" aria-label="搜索消息" value={q} placeholder="搜索消息、QQ、昵称或原因" onChange={e=>{search(e.target.value);reset()}}/>
      <select aria-label="运行状态" value={filter} onChange={e=>{select(e.target.value);reset()}}><option value="">全部结果</option>{Object.entries(status).map(([k,v])=><option value={k} key={k}>{v}</option>)}</select>
      <Button icon={RefreshCw} onClick={()=>{list.refresh();detail.refresh()}}>刷新</Button>
    </div>
    <ErrorNote error={error||list.error} retry={list.refresh}/>
    <div className="pc-row"><small>提示词快照只在内存保留最近 32 次。清除后仍保留发送记录和运行事件。</small>
      <Button onClick={async()=>{
        if(!window.confirm('清除本机所有提示词快照？清除后无法恢复。'))return;
        try{await api('/api/agent/prompt-snapshots',{method:'DELETE'});fail('');detail.refresh()}catch(e){fail(e.message)}
      }}>清除快照</Button></div>
    <div className="pc-split">
      <Panel title="消息" action={<small>{list.data?.total??'—'} 条</small>}>
        <div className="pc-list">{list.data?.items.map(r=><button type="button" className="pc-item" aria-pressed={active===r.id} key={r.id} onClick={()=>choose(r.id)}>
          <div className="pc-between"><strong>{r.nickname||r.userId||'Pippi'}</strong><Tag tone={tones[r.status]}>{status[r.status]||r.status}</Tag></div>
          <span className="pc-clip">{r.text||r.reason||'正在处理'}</span>
          <small>{roomName(db,r.groupId)} · {time(r.at)} {r.firstMs!=null?' · '+ms(r.firstMs):''}</small>
        </button>)}</div>
        {!list.data?.items.length&&<Empty>{list.data?'没有符合条件的记录。':'正在读取…'}</Empty>}
        <Pager offset={offset} total={list.data?.total||0} size={50} onChange={v=>{move(v);choose('')}}/>
      </Panel>
      <Panel title={run?roomName(db,run.groupId):'本轮详情'} action={run?.historyId&&<Button icon={FlaskConical} onClick={()=>replay(run)}>在沙盒重试</Button>}>
        <ErrorNote error={detail.error} retry={detail.refresh}/>
        <RunDetails key={active} run={run}/>
      </Panel>
    </div>
  </>;
}

function Capabilities({db}){
  const [groupId,group]=useState(String(db.groups[0]?.groupId||'private')),[userId,user]=useState(''),[q,search]=useState(''),[state,filter]=useState('');
  const [mode,setMode]=useState(''),[saving,setSaving]=useState(''),[model,setModel]=useState('');
  const data=useResource('/api/agent/capabilities?'+new URLSearchParams({groupId,userId,atBot:'1',mode,saving,model}),12000);
  const c=data.data, matches=(...s)=>s.join(' ').toLowerCase().includes(q.toLowerCase());
  const items=(c?.items||[]).filter(i=>(!state||i.state===state)&&matches(i.entry,i.description,i.kind,i.reason));
  return <>
    <div className="pc-bar">
      <Room db={db} value={groupId} includePrivate onChange={v=>{group(v);user('')}}/>
      <PeopleInput db={db} groupId={groupId} userId={userId} setUserId={user}/>
      <input className="pc-grow" aria-label="搜索功能" placeholder="搜索功能、指令或工具名" value={q} onChange={e=>search(e.target.value)}/>
      <select aria-label="功能状态" value={state} onChange={e=>filter(e.target.value)}><option value="">所有状态</option>{Object.entries(states).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
    </div>
    <div className="pc-bar">
      <label>群模式 <select disabled={groupId==='private'} value={mode} onChange={e=>setMode(e.target.value)}>
        <option value="">沿用群设置</option><option value="mention">仅提及</option><option value="light">轻度参与</option>
        <option value="natural">自然群友</option><option value="silent">静默</option><option value="osu">仅 osu! 指令</option>
      </select></label>
      <label>回复模式 <select value={saving} onChange={e=>setSaving(e.target.value)}>
        <option value="">沿用当前设置</option><option value="on">节能</option><option value="off">普通</option>
      </select></label>
      <label>当前通道内的模型 <input value={model} placeholder={db.settings.effectiveModel||db.settings.model} onChange={e=>setModel(e.target.value)}/></label>
      <Button onClick={()=>{setMode('');setModel('');setSaving('')}}>恢复实际设置</Button>
    </div>
    <p className="pc-note">只预览工具和权限，不保存设置，也不请求模型。仍遵守全局开关。{c&&[c.model,c.saving?'节能':'普通'].join(' · ')}</p>
    <ErrorNote error={data.error} retry={data.refresh}/>
    {c&&<><p className="pc-note">{c.disabled||'以下按明确提及模拟。图片、引用和服务连接还会影响实际调用，以运行记录为准。'}</p>
      <div className="pc-grid">{[[c.first,'起始工具'],[c.images,'取数后开放的发图工具']].map(([tools,label])=><Panel key={label} title={label} action={<Tag>{tools.length}</Tag>}>
        {tools.filter(t=>matches(t.name,t.description)).map(t=><Detail key={t.name} label={t.name}><p>{t.description}</p><Detail label="参数" value={t.parameters}/></Detail>)}
        {!tools.length&&<Empty>当前条件下没有开放。</Empty>}
      </Panel>)}</div>
      <Panel title="功能与指令" action={<small>{items.length} 项</small>}>
        {items.map(i=><div className="pc-entry" key={i.id}><div className="pc-between"><strong>{i.entry}</strong><Tag tone={tones[i.state]}>{states[i.state]||i.state}</Tag></div>
          <p>{i.description}</p><small>{i.reason}{i.last?' · 本群最近调用 '+time(i.last.at)+(i.last.ok?' 成功':' 失败'):''}</small></div>)}
        {!items.length&&<Empty>没有符合条件的功能。</Empty>}
      </Panel></>}
  </>;
}

async function readImage(file) {
  if (!file) return '';
  if (file.size > 1_350_000) throw new Error('请使用 1.3 MB 以内的图片');
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onload=()=>resolve(reader.result);
    reader.onerror=()=>reject(new Error('图片读取失败'));
    reader.readAsDataURL(file);
  });
}

function Sandbox({db,replay}){
  const [form,set]=useState(()=>({
    groupId:replay?.groupId||String(db.groups[0]?.groupId||'private'),userId:replay?.userId||'',
    nickname:replay?.nickname||'',text:replay?.text||'',atBot:replay?.atBot??true,
    groupMode:'',memberPolicy:'',isolated:!replay,model:'',override:false,personality:db.settings.personalityPrompt||'',
    saving:'',allowQueries:false,historyId:replay?.historyId||'',replyMessageId:replay?.replyMessageId||'',
    image:'',useMemory:true,useGroupProfile:true,useRelationship:true,
  }));
  const [turns,store]=useState([]),[view,show]=useState(null),[sessionId,session]=useState(''),[busy,wait]=useState(false),[error,fail]=useState('');
  const controller=useRef(null),sessionRef=useRef(''),last=useRef(null);
  const update=(patch)=>set(old=>({...old,...patch}));
  const drop=()=>{if(sessionRef.current)void api('/api/sandbox/'+encodeURIComponent(sessionRef.current),{method:'DELETE'}).catch(()=>{});sessionRef.current=''};
  useEffect(()=>()=>{controller.current?.abort();drop()},[]);
  const reset=(patch={})=>{controller.current?.abort();drop();session('');store([]);show(null);fail('');wait(false);update({historyId:'',replyMessageId:'',image:'',...patch})};
  const members=(db.users||[]).filter(m=>String(m.groupId)===form.groupId);
  const member=members.find(m=>String(m.userId)===form.userId);
  const locked=busy||!!sessionId;
  const disabled=db.settings.globalPaused||db.settings.llmEnabled===false;
  const run=async(callLlm,fork=false)=>{
    if(busy)return;
    const ac=new AbortController();controller.current=ac;wait(true);fail('');
    const input=fork?{...last.current,model:form.model,override:form.override,personality:form.personality,saving:form.saving,allowQueries:form.allowQueries}:form;
    try{
      const result=await api('/api/sandbox',{method:'POST',timeoutMs:245000,signal:ac.signal,body:{
        ...input,sessionId,forkFrom:fork?turns.at(-1).result.messageId:undefined,callLlm,personality:input.override?input.personality:undefined,
        saving:input.saving===''?undefined:input.saving==='on',
      }});
      if(ac.signal.aborted)return;
      show(result);
      if(!callLlm)return;
      if(fork)drop();
      last.current=input;sessionRef.current=result.sessionId;session(result.sessionId);
      store(old=>[...old,{input,result,fork}]);
      update({text:'',replyMessageId:'',image:'',historyId:''});
    }catch(e){if(!ac.signal.aborted)fail(e.message)}
    finally{if(controller.current===ac)wait(false)}
  };
  const messages=(db.messages||[]).filter(m=>String(m.groupId)===form.groupId&&m.inContext!==false&&m.sourceMessageId).slice(-60).reverse();
  const quote=(id)=>update({replyMessageId:id});
  return <div className="pc-sandbox">
    <Panel title="模拟环境" action={<Button icon={RotateCcw} onClick={()=>reset()}>新会话</Button>}>
      <fieldset disabled={locked}>
        <label>会话范围<Room db={db} value={form.groupId} includePrivate onChange={v=>reset({groupId:v,userId:'',nickname:'',text:''})}/></label>
        <label>发言人<PeopleInput db={db} groupId={form.groupId} userId={form.userId} setUserId={v=>update({userId:v,nickname:'',historyId:''})}/></label>
        <label>昵称<input placeholder={member?.nickname||'可选'} value={form.nickname} onChange={e=>update({nickname:e.target.value})}/></label>
        <label>上下文<select value={form.isolated?'blank':'room'} onChange={e=>update({isolated:e.target.value==='blank',replyMessageId:'',historyId:''})}><option value="blank">空白对话</option><option value="room">使用所选会话的记录</option></select></label>
        {form.groupId!=='private'&&<><label>群模式<select value={form.groupMode} onChange={e=>update({groupMode:e.target.value})}><option value="">沿用群设置</option>{Object.entries(modes).filter(([id])=>id!=='private').map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
        <label>成员策略<select value={form.memberPolicy} onChange={e=>update({memberPolicy:e.target.value})}><option value="">沿用成员设置</option><option value="normal">普通</option><option value="muted">少回应</option><option value="blocked">不回应</option></select></label></>}
        {!form.isolated&&[['useMemory','个人记忆'],['useGroupProfile','群画像'],['useRelationship','关系记录']].map(([id,label])=><label key={id} className="pc-check"><input type="checkbox" checked={form[id]} onChange={e=>update({[id]:e.target.checked})}/>{label}</label>)}
      </fieldset>
      {sessionId&&<small>要切换群或身份，请先新建会话。</small>}
      <label>临时模型<input value={form.model} placeholder={db.settings.effectiveModel||db.settings.model} onChange={e=>update({model:e.target.value})}/></label>
      <label>回复模式<select value={form.saving} onChange={e=>update({saving:e.target.value})}><option value="">沿用当前设置</option><option value="off">普通</option><option value="on">节能</option></select></label>
      <label className="pc-check"><input type="checkbox" checked={form.override} onChange={e=>update({override:e.target.checked})}/>临时修改人格补充</label>
      {form.override&&<textarea aria-label="沙盒人格" rows={7} value={form.personality} onChange={e=>update({personality:e.target.value})}/>}
      <label className="pc-check"><input type="checkbox" checked={form.allowQueries} onChange={e=>update({allowQueries:e.target.checked})}/>允许真实资料查询</label>
    </Panel>
    <div className="pc-stack">
      <Panel title="试聊" action={<Tag tone="accent">仅在沙盒发送</Tag>}>
        <p className="pc-note">试聊使用当前模型通道，消耗计入用量。QQ 发送在本地模拟，管理指令、对外 Bot 指令和生图不会执行。沙盒记忆独立，闲置 30 分钟后失效。</p>
        {form.historyId&&<p className="pc-note">正在重建历史会话。使用该消息之前的可用记录和当前配置、记忆，结果可能不同。</p>}
        {disabled&&<p className="pc-error">全局暂停或 LLM 已关闭，仍可预览上下文。</p>}
        <div className="pc-conversation">
          {!turns.length&&<Empty>输入一条消息，试试 Pippi 会不会接话。也可以只看输入，不调用模型。</Empty>}
          {turns.map(({input,result,fork},i)=><article key={result.messageId}>
            {fork&&<p className="pc-note">从相同输入另开一次测试，使用当前临时设置。</p>}
            <div className="pc-bubble"><small>{input.nickname||input.userId||'模拟成员'} {input.atBot?'· @Pippi':''} {input.replyMessageId?'· 引用消息':''}</small>{input.text}{input.image&&<img alt="上传的图片" src={input.image}/>}</div>
            {result.sent.map(m=><div key={m.messageId} className="pc-bubble pc-own"><small>Pippi · {ms(m.elapsedMs)}</small>{m.text}{m.images.map((url,j)=><img key={j} src={url} alt="沙盒生成的卡片"/>)}
              <button type="button" className="pc-link" onClick={()=>quote(m.messageId)}>引用</button></div>)}
            {!result.sent.length&&<p className="pc-note">{result.decision.reason||'本轮未发送'}</p>}
            <Button onClick={()=>show(result)}>第 {i+1} 轮详情 · {ms(result.run.elapsedMs)}</Button>
          </article>)}
        </div>
        <ErrorNote error={error}/>
        {form.replyMessageId&&<div className="pc-row"><Tag>已选择引用 · {form.replyMessageId}</Tag><Button icon={X} aria-label="取消引用" onClick={()=>quote('')}/></div>}
        {!form.isolated&&<select aria-label="引用历史消息" value={messages.some(m=>m.sourceMessageId===form.replyMessageId)?form.replyMessageId:''} onChange={e=>quote(e.target.value)}>
          <option value="">引用本会话历史消息…</option>{messages.map(m=><option value={m.sourceMessageId} key={m.id}>{m.nickname} · {String(m.content||'图片').slice(0,48)}</option>)}
        </select>}
        <textarea rows={3} aria-label="试聊内容" placeholder="给 Pippi 发消息，Ctrl + Enter 试聊" value={form.text} disabled={busy} onChange={e=>update({text:e.target.value})} onKeyDown={e=>{if(e.ctrlKey&&e.key==='Enter'&&!disabled)void run(true)}}/>
        {form.image&&<div className="pc-row"><img className="pc-thumb" src={form.image} alt="待发送图片"/><Button onClick={()=>update({image:''})}>移除图片</Button></div>}
        <div className="pc-bar">
          {form.groupId!=='private'&&<label className="pc-check"><input type="checkbox" checked={form.atBot} onChange={e=>update({atBot:e.target.checked})}/>@ Pippi</label>}
          <label className="pc-button"><ImagePlus size={15}/>图片<input hidden type="file" accept="image/png,image/jpeg,image/webp" onChange={async e=>{const file=e.target.files[0];e.target.value='';try{update({image:await readImage(file)})}catch(err){fail(err.message)}}}/></label>
          <span className="pc-grow"/>
          <Button disabled={busy||(!form.text.trim()&&!form.image)} onClick={()=>run(false)}>预览输入</Button>
          {busy?<Button icon={Square} onClick={()=>{controller.current?.abort();wait(false);fail('已取消。已发生的调用仍计入用量。')}}>停止</Button>:
            <Button tone="primary" icon={Send} disabled={disabled||(!form.text.trim()&&!form.image)} onClick={()=>run(true)}>发送到沙盒</Button>}
        </div>
        {turns.length>0&&<Button disabled={busy||disabled} onClick={()=>run(true,true)}>保留上轮之前的上下文，用当前设置重试</Button>}
      </Panel>
      {view?.preview&&<Panel title="输入预览"><Tag>{view.blocked?'当前条件拦截':'尚未执行模型判断'}</Tag><p>{view.decision.reason}</p><p className="pc-note">这里只检查基础条件和初始上下文。工具、社交判断和真实模型输入请在试聊记录中查看。</p><Detail label="初始上下文" value={view.promptPreview}/></Panel>}
      {view?.run&&<Panel title="沙盒执行记录"><RunDetails key={view.messageId} run={view.run} compact/><Detail label="本轮沙盒状态变化" value={view.changes}/></Panel>}
    </div>
  </div>
}

export function AgentPage({db,initial={},onNavigate}){
  const [tab,setTab]=useState(initial.tab==='tools'?'tools':'runs'),[replay,start]=useState(null),[version,bump]=useState(0);
  return <div className="pc">
    <div className="pc-heading"><div><h1>Agent</h1><p>从一条消息查看判断、工具调用和实际送达情况。</p></div><RuntimeBadges settings={db.settings}/></div>
    <Tabs items={[[ 'runs','运行记录',Activity],['sandbox','对话沙盒',FlaskConical],['tools','功能与工具',Boxes]]} value={tab} onChange={setTab}/>
    {tab==='runs'&&<Runs db={db} initial={initial} replay={r=>{start(r);bump(v=>v+1);setTab('sandbox')}}/>}
    <div hidden={tab!=='sandbox'}><Sandbox key={version} db={db} replay={replay}/></div>
    {tab==='tools'&&<Capabilities db={db}/>}
    <div className="pc-footer"><Button icon={Bot} onClick={()=>onNavigate('pippi')}>查看 Pippi 的状态</Button><Button icon={ChevronRight} onClick={()=>onNavigate('logs')}>详细日志</Button></div>
  </div>
}
