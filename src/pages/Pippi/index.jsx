import React, { useState } from 'react';
import { Activity, ArrowUpRight, BookOpen, Compass, Eye, Heart, History, RefreshCw, Search, Settings, Sparkles } from 'lucide-react';
import { usePippiOverview, useResource } from '../../app/resources.js';
import { api } from '../../lib/api.js';
import { Button, Panel, Tabs, Tag, Empty, ErrorNote, Detail, Pager, Room, RuntimeBadges, time, count, ms, origins, outcome, modes, stages, actions } from '../Agent/shared.jsx';

const sources={member:'成员主动设置',social:'本会话相处记录',default:'默认'};
const kinds={experience:'经历',relationship:'关系变化',observation:'群聊观察',send:'发出的消息'};
const score=p=>p.owner?'Owner':p.affinity?.score==null?'暂无好感记录':'好感 '+Number(p.affinity.score).toFixed(1);
function LinkRun({id,go}){
  return id?<Button icon={ArrowUpRight} onClick={()=>go('agent',{requestId:id})}>查看原消息</Button>:null;
}
function Turn({item,go,names}){
  const latest=item.stages[0];
  const confirmed=item.receipts.some(r=>r.outcome==='confirmed_success'&&!['notice','random_image'].includes(r.module));
  const failed=item.receipts.some(r=>r.outcome==='confirmed_failure');
  const label=confirmed?'已送达':failed?'发送失败':latest.stage==='guard'?'被拦下':latest.stage==='failure'?'判断失败':latest.action==='reply'?'决定回答':actions[latest.action]||latest.action;
  return <div className="pc-entry">
    <div className="pc-between"><strong>{names[item.userId]||item.userId}</strong><Tag tone={confirmed?'ok':failed||latest.stage==='failure'?'warn':''}>{label}</Tag></div>
    {item.text&&<p>{item.text}</p>}<p className="pc-note">{latest.reason}</p>
    <small>{time(item.createdAt)} · {stages[latest.stage]||latest.stage}</small>
    <Detail label={'本轮经过 · '+item.stages.length+' 个阶段'}>
      {item.stages.slice().reverse().map(s=><p key={s.id}><b>{stages[s.stage]||s.stage}</b> · {s.reason}
        {(s.durationMs>0||s.totalTokens>0)&&<small>　{ms(s.durationMs)} · {count(s.totalTokens)} Token</small>}</p>)}
      {item.receipts.map((r,i)=><p key={i}>{origins[r.module]||r.module} · {outcome[r.outcome]||'无独立回执'}</p>)}
      <LinkRun id={item.requestId} go={go}/>
    </Detail>
  </div>;
}
function Preferences({person,scope,mutate}){
  const v=person.view;
  const [names,setNames]=useState((v?.preferredNames||[]).join('\n')),[style,setStyle]=useState(v?.style||'');
  if(!v)return null;
  return <Detail label="校正本会话中学到的称呼与表达偏好">
    <p className="pc-note">成员主动设置的称呼和风格优先。这里的改动只影响所选会话。</p>
    <label>称呼，每行一个，最多三个<textarea value={names} onChange={e=>setNames(e.target.value)}/></label>
    <label>相处方式<textarea value={style} onChange={e=>setStyle(e.target.value)}/></label>
    <Button onClick={()=>mutate('/api/social/preferences','PATCH',{userId:person.userId,scope,preferredNames:names.split('\n').map(s=>s.trim()).filter(Boolean),style,revision:v.revision})}>保存校正</Button>
  </Detail>
}
function Relationships({s,choose,go,mutate}){
  const [q,set]=useState('');
  const people=s.people.filter(p=>[p.nickname,p.userId].join(' ').toLowerCase().includes(q.toLowerCase()));
  const p=s.person;
  return <div className="pc-split">
    <Panel title="本群成员" action={<small>{people.length} 人</small>}>
      <input aria-label="查找成员" placeholder="昵称或 QQ" value={q} onChange={e=>set(e.target.value)}/>
      <div className="pc-list">{people.map(item=><button type="button" key={item.userId} className="pc-item" aria-pressed={item.userId===p?.userId} onClick={()=>choose(item.userId)}>
        <div className="pc-between"><strong>{item.nickname||item.userId}</strong><Tag tone={item.owner?'accent':''}>{score(item)}</Tag></div>
        {item.nickname&&item.nickname!==item.userId&&<small>{item.userId}</small>}
      </button>)}</div>
      {!people.length&&<Empty>没有找到成员。</Empty>}
    </Panel>
    {!p?<Panel title="相处记录"><Empty>选择一位成员，查看本群记忆和关系变化。好感与熟悉程度在同一机器人账号下共享。</Empty></Panel>:
    <div className="pc-stack">
      <Panel title={p.nickname} action={<Tag>{score(p)}</Tag>}>
        <small>{p.nickname&&p.nickname!==p.userId&&'QQ '+p.userId+' · '}熟悉程度 {p.familiarity==null?'暂无记录':Number(p.familiarity).toFixed(1)} · {time(p.view?.lastEvaluatedAt)}</small>
        <h3>相处印象</h3><p>{p.view?.summary||p.impression||'还没有形成本群印象。'}</p>
        {p.view?.summary&&p.impression&&<p className="pc-note">群聊观察 · {p.impression}</p>}
        {p.view?.mood?.reason&&<p>{p.view.mood.label} · {p.view.mood.reason}</p>}
        <h3>实际使用的偏好</h3>
        <p>{p.preferences.names.join('、')||'自然称呼'} <Tag>{sources[p.preferences.nameSource]}</Tag></p>
        <p>{p.preferences.style||'随语境交流'} <Tag>{sources[p.preferences.styleSource]}</Tag></p>
        <Preferences key={p.userId+'-'+p.view?.revision} person={p} scope={s.scope} mutate={mutate}/>
      </Panel>
      <Panel title="本群长期记忆" action={p.memory&&<Button onClick={()=>go('memory',{userId:p.userId,profileId:p.memory.id})}>查看与校正</Button>}>
        {p.memory?<>{['summary','traits','preferences','manualNotes'].map(k=>p.memory[k]&&<p key={k}>{String(p.memory[k])}</p>)}<small>{time(p.memory.updatedAt)}</small></>:<Empty>本群没有可用的长期画像。</Empty>}
      </Panel>
      <Panel title="共同经历">{p.experiences.map(e=><div className="pc-entry" key={e.id}>{e.fact}<p className="pc-note">{e.impression}</p><small>{time(e.createdAt)}</small></div>)}
        {!p.experiences.length&&<Empty>还没有记录。</Empty>}</Panel>
      <Panel title="关系变化">{p.transitions.map((t,i)=><div className="pc-entry" key={t.id}>
        <small>{time(t.createdAt)} · {t.source}</small><p>{t.reason}</p>
        <Detail label="变化前后" value={{before:t.before,after:t.after}}/>
        {!i&&<Button onClick={()=>mutate('/api/social/revert','POST',{transitionId:t.id})}>撤销这次变化</Button>}
      </div>)}{!p.transitions.length&&<Empty>暂无变化。</Empty>}</Panel>
    </div>}
  </div>
}
function Entry({e,s,go,mutate}){
  const [editing,edit]=useState(false),[fact,setFact]=useState(e.title||''),[impression,setImpression]=useState(e.text||''),[forget,confirm]=useState(false);
  const path='/api/social/self/experiences/'+encodeURIComponent(e.id);
  const name=id=>s.names[id]||id;
  return <article className="pc-entry">
    <div className="pc-between"><div className="pc-row"><Tag tone={e.kind==='experience'?'accent':''}>{kinds[e.kind]}</Tag>
      <small>{e.scope==='public'?'公开经历':'仅本群'}{e.userId?' · '+name(e.userId):''}{e.corrected?' · 已校正':''}</small></div><small>{time(e.createdAt)}</small></div>
    <h3>{e.kind==='send'?(origins[e.title]||e.title)+' · '+(outcome[e.outcome]||'无独立回执'):e.title}</h3>
    {e.text&&<p>{e.kind==='experience'?'她的看法 · ':''}{e.text}</p>}
    {e.participants?.length>0&&<small>相关人物 · {e.participants.map(name).join('、')}</small>}
    <LinkRun id={e.requestId} go={go}/>
    {e.kind==='experience'&&<>
      <Detail label={'来源 '+e.sources.length+' · 相关关系记录 '+e.related.length}>
        {e.sources.map(source=><p key={source.id}>{time(source.at)} · {source.kind==='reading'?'阅读':'消息'} {source.url?<a href={source.url} target="_blank" rel="noreferrer">{source.title||source.url}</a>:source.title||source.id} <LinkRun id={source.requestId} go={go}/></p>)}
        {e.related.map(t=><p key={t.id}>{name(t.userId)} · {t.reason}</p>)}
        <small>关联依据为相同来源消息。校正经历后，请核对相关人物画像和关系记录。</small>
      </Detail>
      {editing?<><label>事实<textarea value={fact} onChange={v=>setFact(v.target.value)}/></label><label>她的看法<textarea value={impression} onChange={v=>setImpression(v.target.value)}/></label>
        <div className="pc-row"><Button tone="primary" onClick={async()=>{if(await mutate(path,'PATCH',{revision:e.revision,fact,impression}))edit(false)}}>保存校正</Button><Button onClick={()=>edit(false)}>取消</Button></div></>:
        <div className="pc-row"><Button onClick={()=>edit(true)}>校正</Button><Button onClick={()=>confirm(true)}>忘记</Button></div>}
      {forget&&<div className="pc-error">忘记这段经历及相关关注？原消息和独立的画像仍保留。<Button onClick={()=>mutate(path,'DELETE',{revision:e.revision})}>确认忘记</Button><Button onClick={()=>confirm(false)}>取消</Button></div>}
    </>}
  </article>
}

function PippiRoom({db,groupId,select,initial,go}){
  const [tab,change]=useState(initial.tab||'now'),[userId,person]=useState(initial.userId||'');
  const [day,setDay]=useState('');
  const [archiveIndex,openArchive]=useState(null);
  const archive=useResource(tab==='room'&&archiveIndex!==null?'/api/pippi/observation-archive?index='+archiveIndex:'');
  const [query,filter]=useState({q:'',kind:'',person:'',speaker:'',offset:0,turnOffset:0});
  const [error,fail]=useState(''),[busy,lock]=useState(false);
  const update=patch=>filter(old=>({...old,offset:0,turnOffset:0,...patch}));
  // This component is keyed by groupId. Keep the filters mounted while typing in this room.
  const resource=usePippiOverview(groupId,{userId,...query},{keepPrevious:true});
  const data=resource.data,s=data?.selected,self=data?.self,p=s?.presence,a=self?.activity;
  async function mutate(url,method,body){
    if(busy)return false;
    lock(true);fail('');
    try{await api(url,{method,body});resource.refresh();return true}
    catch(err){fail(err.message);return false}
    finally{lock(false)}
  }
  const settings=()=>go('social',{scope:s?.scope,userId});
  const activity=a?.blockedReason||(a?.busy?'正在阅读或整理':'等待合适的活动机会');
  return <div className="pc">
    <div className="pc-heading"><div><h1>Pippi</h1><p>查看她最近的经历、在意的事和这个群里的来往。</p></div>
      <div className="pc-row"><Room db={db} value={groupId} onChange={select}/><Button icon={RefreshCw} onClick={resource.refresh} aria-label="刷新"/></div>
    </div>
    <RuntimeBadges settings={db.settings}/>
    <Tabs items={[[ 'now','此刻',Sparkles],['people','人际关系',Heart],['life','记忆与经历',History],['room','群聊感知',Eye],['turns','接话记录',Activity],['activity','自主活动',BookOpen]]} value={tab} onChange={change}/>
    <ErrorNote error={error||resource.error} retry={resource.refresh}/>
    {!data&&!resource.error&&<Empty>正在读取本群状态…</Empty>}
    {data&&!s&&<Panel title="没有群聊"><Button onClick={()=>go('groups')}>管理群聊</Button></Panel>}
    {s&&<>
      {tab==='now'&&<>
        <section className="pc-hero">
          <div className="pulse-disc" aria-hidden="true"><i/><i/><i/><i/><i/></div>
          <div>
            <div className="pc-row"><Tag tone="accent">当前心情</Tag><small>{time(self.mood.updatedAt)}</small></div>
            <h2>{self.mood.label}</h2>
            <p>{self.mood.reason||'还没有可在本群展示的心情说明。'}</p>
            {self.moodSources.slice(0,2).map(id=><LinkRun key={id} id={id} go={go}/>)}
            <div className="pc-row"><Tag>{modes[s.participation.mode]||s.participation.mode}</Tag><Tag>{data.identity.presenceEnabled?'常驻感知已启用':'常驻感知关闭'}</Tag><Tag>{data.identity.socialV2Enabled?'社交判断已启用':'社交判断关闭'}</Tag></div>
            <p className="pc-note">{s.participation.reason||'本群按当前模式参与交流'} · {activity}</p>
          </div>
        </section>
        <div className="pc-grid">
          <Panel title="最近在意" action={<small>本群与公开关注</small>}>
            {self.focus.map(f=><div className="pc-entry" key={f.id}><p>{f.text}</p><small>{f.scope==='public'?'公开':'本群'} · {time(f.createdAt)}</small> <Button onClick={()=>mutate('/api/social/self/focus/'+f.id+'/end','POST',{revision:data.revision.self})}>结束关注</Button></div>)}
            {self.localFocus.map((f,i)=><p key={i}>{f} <Tag>本群观察</Tag></p>)}
            {!self.focus.length&&!self.localFocus.length&&<Empty>还没有正在关注的事。</Empty>}
          </Panel>
          <Panel title="最近经历" action={<Button onClick={()=>{update({kind:'experience',q:'',person:''});change('life')}}>查看全部 {s.experienceTotal}</Button>}>
            {s.experiences.slice(0,3).map(e=><div className="pc-entry" key={e.id}>{e.fact}<br/><small>{time(e.createdAt)} · {e.scope==='public'?'公开':'本群'}</small></div>)}
            {!s.experiences.length&&<Empty>还没有可见经历。</Empty>}
          </Panel>
          <Panel title="最近的判断" action={<Button onClick={()=>{update({speaker:''});change('turns')}}>查看全部</Button>}>
            {s.latestTurns.slice(0,3).map(t=><Turn key={t.id} item={t} names={s.names} go={go}/>)}
            {!s.latestTurns.length&&<Empty>本群还没有判断记录。</Empty>}
          </Panel>
          <Panel title="她发出的消息" action={<Button onClick={()=>go('agent',{groupId})}>打开 Agent</Button>}>
            {s.latestActions.map(e=><div className="pc-entry" key={e.id}><small>{time(e.createdAt)} · {origins[e.title]||e.title} · {outcome[e.outcome]||'无独立回执'}</small><p className="pc-clip">{e.text||'图片或附件'}</p><LinkRun id={e.requestId} go={go}/></div>)}
            {!s.latestActions.length&&<Empty>当前历史窗口没有发出记录。</Empty>}
          </Panel>
        </div>
      </>}
      {tab==='people'&&<Relationships s={s} choose={person} go={go} mutate={mutate}/>}
      {tab==='life'&&<>
        <div className="pc-bar">
          <Search size={17}/><input className="pc-grow" aria-label="搜索经历" placeholder="搜索事实、看法、成员或消息内容" value={query.q} onChange={e=>update({q:e.target.value})}/>
          <label>日期 <input type="date" value={day} onChange={e=>{
            const v=e.target.value,start=new Date(v+'T00:00:00'),from=start.getTime();
            setDay(v);update({from:v?from:'',until:v?start.setDate(start.getDate()+1):''});
          }}/></label>
          <select aria-label="记录类型" value={query.kind} onChange={e=>update({kind:e.target.value})}><option value="">全部类型</option>{Object.entries(kinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
          <select aria-label="相关人物" value={query.person} onChange={e=>update({person:e.target.value})}><option value="">所有成员</option>{s.people.map(u=><option key={u.userId} value={u.userId}>{u.nickname}</option>)}</select>
        </div>
        <Panel title="时间线" action={<Tag>{s.timelineTotal} 条</Tag>}>
          <p className="pc-note">按时间倒序。经历包含公开阅读和本群事件。消息、观察与关系变化受各自的历史保留范围限制。</p>
          {s.timeline.map(e=><Entry key={e.kind+e.id+'-'+e.revision} e={e} s={s} go={go} mutate={mutate}/>)}
          {!s.timeline.length&&<Empty>没有匹配记录。</Empty>}
          <Pager offset={query.offset} total={s.timelineTotal} onChange={offset=>update({offset})}/>
        </Panel>
      </>}
      {tab==='room'&&<>
        <div className="pc-grid">
          <Panel title="本群感知" action={<Tag>{p?.busy?'正在整理':p?.pending?'等待整理':'空闲'}</Tag>}>
            <p>{data.identity.presenceEnabled?'已开启常驻感知':'已关闭常驻感知'} · {s.participation.reason||modes[s.participation.mode]}</p>
            <small>更新于 {time(p?.updatedAt)} · 待处理 {p?.pending||0} 条</small>
            {self.hasObservation&&<p>观察中的精力 {self.energy}/100 · 兴趣 {self.interest}/100</p>}
            {data.archived>0&&<>
              <p className="pc-note">本机隔离了 {data.archived} 份旧观察。可能混有其他群的内容，仅供你核对，不进入聊天。</p>
              <Button onClick={()=>openArchive(archiveIndex===null?0:null)}>{archiveIndex===null?'查看隔离记录':'收起隔离记录'}</Button>
              {archiveIndex!==null&&<><ErrorNote error={archive.error}/>{archive.data&&<>
                <Detail label={'隔离时间 '+time(archive.data.record?.at)} value={archive.data.record?.value}/>
                <Pager offset={archiveIndex} size={1} total={archive.data.total} onChange={openArchive}/>
              </>}</>}
            </>}
            <Button onClick={()=>go('model')}>感知设置</Button>
          </Panel>
          <Panel title="还没聊完">{p?.openThreads.map((t,i)=><div className="pc-entry" key={t.id||i}><strong>{t.topic}</strong><p>{t.note}</p></div>)}{!p?.openThreads.length&&<Empty>没有未完话题。</Empty>}</Panel>
          <Panel title="最近观察">{p?.recent.map((o,i)=><div className="pc-entry" key={i}>{o.noticed}<br/><small>{time(o.createdAt)} · {o.topic||'未分类'}</small></div>)}{!p?.recent.length&&<Empty>本群暂无观察。</Empty>}</Panel>
          <Panel title="群里的梗与习惯">{p?.cultureDetails.map((c,i)=><div className="pc-entry" key={i}><strong>{c.phrase}</strong><p>{c.meaning}</p></div>)}{!p?.cultureDetails.length&&<Empty>暂无记录。</Empty>}</Panel>
          <Panel title="最近遇见的人">{p?.peopleDetails.map(u=><button className="pc-item" key={u.userId} onClick={()=>{person(u.userId);change('people')}}><b>{s.names[u.userId]||u.userId}</b><span>{u.impression||'尚无印象'}</span></button>)}{!p?.peopleDetails.length&&<Empty>暂无记录。</Empty>}</Panel>
          <Panel title="本群长期指令">{s.directives.map((d,i)=><div className="pc-entry" key={d.id||i}>{d.text}<br/><small>{time(d.updatedAt||d.createdAt)}</small></div>)}{!s.directives.length&&<Empty>暂无生效的指令。</Empty>}</Panel>
        </div>
      </>}
      {tab==='turns'&&<Panel title="本群接话" action={<Button onClick={settings}>参与设置</Button>}>
        <p>{s.participation.reason||modes[s.participation.mode]} · 每小时自然接话评估 {s.assessmentLimit||'不限'} · 发言冷却 {db.groups.find(g=>String(g.groupId)===groupId)?.cooldownSec??30} 秒</p>
        <select aria-label="筛选接话成员" value={query.speaker} onChange={e=>update({speaker:e.target.value})}><option value="">所有成员</option>{s.people.map(u=><option key={u.userId} value={u.userId}>{u.nickname}</option>)}</select>
        {s.turns.map(t=><Turn key={t.id} item={t} names={s.names} go={go}/>)}
        {!s.turns.length&&<Empty>当前范围没有接话记录。</Empty>}
        <Pager offset={query.turnOffset} total={s.turnTotal} onChange={turnOffset=>update({turnOffset})}/>
      </Panel>}
      {tab==='activity'&&<div className="pc-grid">
        <Panel title="自主阅读" action={<Button icon={Settings} onClick={settings}>活动设置</Button>}>
          <h3>{activity}</h3>
          <p>今日使用 {count(a.tokens)} Token · {a.unlimitedTokens?'不设 Token 上限':'每日上限 '+count(a.dailyTokens)}</p>
          <p>今日唤醒 {a.wakes} / {a.maxWakes} · 待阅读 {a.pending} 条</p>
          <p>上次唤醒　{time(a.lastWakeAt)}</p><p>最早下次　{a.nextWakeAt?time(a.nextWakeAt):'未安排'}</p>
          <small>{a.lastOutcome||'还没有完成自主活动。'}</small>
        </Panel>
        <Panel title="活动记录">{a.logs.map((l,i)=><div className="pc-entry" key={i}><small>{time(l.at)} · {l.status}</small><p>{l.detail}</p></div>)}{!a.logs.length&&<Empty>暂无活动。</Empty>}</Panel>
      </div>}
      <div className="pc-footer"><Button icon={Sparkles} onClick={()=>go('persona')}>编辑人设</Button><Button icon={Settings} onClick={settings}>接话与好感</Button><Button icon={Compass} onClick={()=>go('agent',{groupId})}>Agent 运行记录</Button></div>
    </>}
  </div>
}

export function PippiPage({db,initial={},onNavigate}){
  const [groupId,select]=useState(initial.groupId||String(db.groups[0]?.groupId||''));
  return <PippiRoom key={groupId} db={db} groupId={groupId} select={select} initial={initial} go={onNavigate}/>;
}
