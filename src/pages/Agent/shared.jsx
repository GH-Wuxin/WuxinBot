import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api.js';
import './console.css';

export const time = v => v ? new Date(v).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '尚无记录';
export const ms = n => n == null ? '—' : n < 1000 ? Math.round(n)+' ms' : (n/1000).toFixed(2)+' 秒';
export const count = n => Number(n||0).toLocaleString('zh-CN');
export const modes = {silent:'静默',mention:'仅提及',light:'轻度参与',natural:'自然群友',osu:'仅 osu! 指令',private:'Owner 私聊'};
export const origins = {reply:'聊天回复',tool:'工具结果',random_image:'随机图片',notice:'提示',command:'管理指令',quick_command:'快捷指令',self_event:'账号消息',forward:'合并转发'};
export const outcome = {confirmed_success:'已送达',confirmed_failure:'发送失败',pending:'等待回执',unknown:'未确认',accepted_unknown:'未确认'};
export const actions = {pass:'略过',reply:'回答',react:'轻回应',wait:'等后续'};
export const stages = {assessment:'参与判断',delivery:'发送结果',guard:'规则拦截',failure:'判断失败',wait:'等待',revalidation:'发送前复核'};
export function useResource(url,interval=0,keep=false){
  const [snapshot,set]=useState({}),[revision,bump]=useState(0);
  useEffect(()=>{
    if(!url)return;
    const controller=new AbortController();
    let timer;
    const load=async()=>{
      try {
        const data=await api(url,{signal:controller.signal,timeoutMs:18000});
        if(!controller.signal.aborted)set({url,data});
      } catch(err){
        if(!controller.signal.aborted)set(old=>({url,data:keep||old.url===url?old.data:null,error:err.message}));
      } finally {
        if(interval&&!controller.signal.aborted)timer=setTimeout(tick,interval);
      }
    };
    const tick=()=>{if(document.hidden)timer=setTimeout(tick,interval);else load();};
    load();
    return ()=>{clearTimeout(timer);controller.abort();};
  },[url,revision,interval,keep]);
  return {...(url&&(keep||snapshot.url===url)?snapshot:{}),refresh:()=>bump(n=>n+1)};
}
export function Tabs({items,value,onChange}){
  return <nav className="pc-tabs" aria-label="页面内容">{items.map(([id,label,Icon])=><button key={id} type="button" aria-pressed={value===id} onClick={()=>onChange(id)}>{Icon&&<Icon size={16}/>}{label}</button>)}</nav>;
}
export function Button({children,icon:Icon,tone='',...props}){
  return <button type="button" className={'pc-button '+tone} {...props}>{Icon&&<Icon size={15}/>}{children}</button>;
}
export function Panel({title,action,children,className=''}){return <section className={'pc-panel '+className}>{title&&<header><h2>{title}</h2>{action}</header>}{children}</section>}
export function Tag({children,tone=''}){return <span className={'pc-tag '+tone}>{children}</span>}
export function Stat({label,value}){return <div className="pc-stat"><small>{label}</small><strong>{value}</strong></div>}
export function Empty({children}){return <p className="pc-empty">{children}</p>}
export function ErrorNote({error,retry}){return error?<div className="pc-error" role="alert">{error}{retry&&<Button icon={RefreshCw} onClick={retry}>重试</Button>}</div>:null}
export function Detail({label,value,children,open=false}){return <details className="pc-detail" open={open||undefined}><summary>{label}</summary>{children||<pre>{typeof value==='string'?value:JSON.stringify(value,null,2)}</pre>}</details>}
export function Pager({offset,total,size=30,onChange}){
  return <div className="pc-pager"><small>{total?Math.min(offset+1,total)+'–'+Math.min(total,offset+size)+' / '+total:'0 条'}</small>
    <Button aria-label="上一页" icon={ChevronLeft} disabled={!offset} onClick={()=>onChange(Math.max(0,offset-size))}/>
    <Button aria-label="下一页" icon={ChevronRight} disabled={offset+size>=total} onClick={()=>onChange(offset+size)}/></div>
}
export function Room({db,value,onChange,all=false,includePrivate=false,disabled=false}){
  return <select aria-label="会话" value={value} disabled={disabled} onChange={e=>onChange(e.target.value)}>
    {all&&<option value="">全部会话</option>}
    {db.groups.map(g=><option value={g.groupId} key={g.groupId}>{g.name||g.groupId} · {modes[g.mode]||g.mode}{g.enabled?'':'（停用）'}</option>)}
    {includePrivate&&db.settings.ownerQq&&<option value="private">Owner 私聊</option>}
  </select>
}
export function PeopleInput({db,groupId,userId,setUserId,disabled=false}){
  const people=new Map();
  for(const m of db.messages||[])if(m.role==='user'&&String(m.groupId)===groupId)people.set(String(m.userId),m.nickname);
  for(const m of db.users||[])if(String(m.groupId)===groupId)people.set(String(m.userId),m.nickname);
  return <><input aria-label="发言人 QQ" list="pc-members" disabled={disabled||groupId==='private'} placeholder="发言人 QQ，可留空" value={groupId==='private'?db.settings.ownerQq:userId} onChange={e=>setUserId(e.target.value)}/>
    <datalist id="pc-members">{[...people].map(([id,name])=><option value={id} key={id}>{name}</option>)}</datalist></>
}
export function RuntimeBadges({settings}){
  return <div className="pc-row"><Tag tone={settings.globalPaused||settings.llmEnabled===false?'warn':'ok'}>{settings.globalPaused?'全局暂停':settings.llmEnabled===false?'全局 LLM 已关闭':'LLM 已开启'}</Tag>
    <Tag>{settings.tokenSavingMode?'节能模式':'普通模式'}</Tag><small>{settings.effectiveModel||settings.model}</small></div>
}

const phase={INGRESS:'收到消息',NORMALIZE:'消息整理',GATE:'参与判断',ROUTER:'工具选择',PROMPT:'构建上下文',TOOL:'工具',MODEL:'模型',REPLY:'组织回复',SEND:'发送',COMPLETE:'结束',ERROR:'异常',KB:'知识库'};
const steps={memory_update_committed:'后台记忆整理',partial_delivery:'部分消息已送达',onebot_message_received:'收到消息',reply_gate_decided:'检查参与条件',execution_path_selected:'本轮开放的工具',prompt_built:'组织上下文',model_call_started:'请求模型',model_call_completed:'模型返回',model_call_failed:'模型请求失败',tool_call_started:'开始调用',tool_call_completed:'工具返回',tool_call_failed:'工具失败',tool_phase_switched:'开放发图工具',tool_batch_parallel:'并行查询',tool_evidence_returned_to_model:'交给模型的结果',bubble_receipt:'消息回执',card_delivered:'已提前发送图片',request_completed:'本轮结束',request_failed:'本轮失败',social_reflection_committed:'后台关系整理',sandbox_command_skipped:'沙盒跳过外部指令'};
export const eventTitle = event => steps[event.name] || phase[event.phase] || event.phase || event.name;
