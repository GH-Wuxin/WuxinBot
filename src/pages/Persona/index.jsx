import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { readPersonaCatalog } from '../../app/resources.js';
import { api } from '../../lib/api.js';

// 版式对齐原型 PAGES.persona：左「人格层」列表 + 右编辑区 + 实际调用记录。
const cloneMap = (value) => value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
const navRowStyle = (active) => ({
  cursor: 'pointer',
  borderRadius: 10,
  background: active ? 'var(--pink-soft)' : undefined,
  padding: '9px 10px',
});

function PreviousPersona({count}) {
  const [items,setItems]=useState(null);
  const [error,setError]=useState('');
  const labels={coreIdentity:'旧版完整人格核心',osuKnowledge:'旧版 osu! 知识',factBoundaries:'旧版事实边界'};
  if(!count)return null;
  async function open(){
    setError('');
    if(items){setItems(null);return}
    try{setItems((await api('/api/persona/archive')).items)}
    catch(err){setError(err.message)}
  }
  return <div className="card">
    <div className="card-head"><span className="card-title">迁移前的原文</span>
      <button className="btn btn-sm btn-ghost" onClick={open}>{items?'收起原文':'查看原文'}</button></div>
    <p className="note">本机保留了 {count} 份旧设置，仅供核对。旧版工具段落里的个人偏好可以复制到相应的表达设置。</p>
    {error&&<p role="alert">{error}</p>}
    {items?.map((item,i)=><details key={i}><summary>{labels[item.field]||item.field}</summary>
      <pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.content}</pre></details>)}
  </div>;
}

export function PersonaPage({ db, saveSettings, onNavigate }) {
  const settings = db?.settings || {};
  const [draft, setDraft] = useState(() => ({
    botNames: settings.botNames || '',
    personalityPrompt: settings.personalityPrompt || '',
    personaPromptSections: cloneMap(settings.personaPromptSections),
    personaModulePrompts: cloneMap(settings.personaModulePrompts),
  }));
  const [dirty, setDirty] = useState(false);
  const [baselineSaved, setBaselineSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [catalog, setCatalog] = useState({ modules: [], sections: [] });
  const [calls, setCalls] = useState([]);
  const [traces, setTraces] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState({ type: 'section', id: 'sharedVoice' });
  const [selectedCallId, setSelectedCallId] = useState('');

  useEffect(() => {
    if (dirty) return;
    setDraft({
      botNames: settings.botNames || '',
      personalityPrompt: settings.personalityPrompt || '',
      personaPromptSections: cloneMap(settings.personaPromptSections),
      personaModulePrompts: cloneMap(settings.personaModulePrompts),
    });
  }, [settings, dirty]);

  const refreshStudio = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      // Authenticate once before parallel reads; concurrent 401s race the
      // shared admin-password prompt in the API helper.
      setCatalog(await readPersonaCatalog());
    } catch (studioError) {
      setError(studioError?.message || '人格目录加载失败');
      setLoading(false);
      return;
    }
    const [callsResult, tracesResult] = await Promise.allSettled([
      api('/api/persona/prompt-calls?limit=32', { timeoutMs: 10000 }),
      api('/api/request-traces?limit=80', { timeoutMs: 10000 }),
    ]);
    if (callsResult.status === 'fulfilled') setCalls(callsResult.value.promptCalls || []);
    else setError(callsResult.reason?.message || '模型调用记录加载失败');
    if (tracesResult.status === 'fulfilled') setTraces(tracesResult.value.traces || []);
    else if (callsResult.status === 'fulfilled') setError(tracesResult.reason?.message || '工具执行追踪加载失败');
    setLoading(false);
  }, []);

  useEffect(() => { void refreshStudio(); }, [refreshStudio]);

  const updateDraft = (patch) => {
    setBaselineSaved(false);
    setDirty(true);
    setDraft((current) => ({ ...current, ...patch }));
  };

  const saveBaseline = async () => {
    setSaving(true);
    setError('');
    try {
      await saveSettings({ baselinePersonalityPrompt: settings.personalityPrompt ?? '' });
      setBaselineSaved(true);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setSaving(false);
    }
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      await saveSettings({
        botNames: draft.botNames,
        personalityPrompt: draft.personalityPrompt,
        personaPromptSections: draft.personaPromptSections,
        personaModulePrompts: draft.personaModulePrompts,
      });
      setDirty(false);
    } catch (saveError) {
      setError(saveError?.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const sectionItems = catalog.sections || [];
  const moduleItems = catalog.modules || [];
  const activeSection = selected.type === 'section' ? sectionItems.find((item) => item.id === selected.id) : null;
  const activeModule = selected.type === 'module' ? moduleItems.find((item) => item.id === selected.id) : null;
  const visibleCalls = useMemo(() => activeModule ? calls.filter((call) => call.moduleId === activeModule.id) : calls, [activeModule, calls]);
  const selectedCall = visibleCalls.find((call) => call.id === selectedCallId) || visibleCalls[0] || null;
  const relatedTrace = selectedCall?.requestId ? traces.find((trace) => trace.id === selectedCall.requestId) : null;
  const toolEvents = (relatedTrace?.events || []).filter((event) => event.phase === 'TOOL');

  const editSection = (id, content) => updateDraft({
    personaPromptSections: { ...draft.personaPromptSections, [id]: content },
  });
  const resetSection = (id) => {
    const next = { ...draft.personaPromptSections };
    delete next[id];
    updateDraft({ personaPromptSections: next });
  };
  const editModule = (id, content) => updateDraft({
    personaModulePrompts: { ...draft.personaModulePrompts, [id]: content },
  });
  const resetModule = (id) => {
    const next = { ...draft.personaModulePrompts };
    delete next[id];
    updateDraft({ personaModulePrompts: next });
  };

  const program = selected.type === 'program';
  const shared = activeSection?.id === 'sharedVoice';
  const activeTitle = activeSection?.title || activeModule?.name || (program ? '工具与事实规则' : '全局设置');
  const eyebrow = program ? '随程序更新' : shared || selected.type==='global' ? '普通和节能模式共用'
    : activeModule ? '模块补充' : '按场景使用';
  const sectionOverridden = activeSection && Object.prototype.hasOwnProperty.call(draft.personaPromptSections, activeSection.id);

  return <>
    <div className="page-head">
      <div><h1>人设</h1><p>在这里调整 Pippi 的性格和说话习惯。工具说明随程序更新。</p></div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" className="btn btn-ghost" disabled={loading} onClick={() => void refreshStudio()}>{loading ? '刷新中…' : '刷新调用记录'}</button>
        <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={save}>{saving ? '保存中…' : '保存更改'}</button>
      </div>
    </div>

    {error && <div className="note" style={{ color: 'var(--red)', marginBottom: 12 }}>{error}</div>}

    <div className="grid" style={{ gridTemplateColumns: '260px minmax(0,1fr)', gap: 16, alignItems: 'start' }}>
      <div className="card" style={{ maxHeight: 'calc(100vh - 150px)', overflowY: 'auto' }}>
        <div className="card-head"><span className="card-title">人格层</span><span className="muted" style={{ fontSize: 12 }}>{sectionItems.length} 层 · {moduleItems.length} 模块</span></div>
        <div className="rows">
          {sectionItems.map((item) => {
            const active = selected.type === 'section' && selected.id === item.id;
            return <div key={item.id} role="button" tabIndex={0} style={navRowStyle(active)} onClick={() => setSelected({ type: 'section', id: item.id })} onKeyDown={(event) => { if (event.key === 'Enter') setSelected({ type: 'section', id: item.id }); }}>
              <div className="row-title" style={{ fontSize: 13 }}>{item.title}</div>
              {Object.prototype.hasOwnProperty.call(draft.personaPromptSections, item.id) && <div className="row-sub">已自定义</div>}
            </div>;
          })}
          <button type="button" className="btn btn-ghost" style={{...navRowStyle(program),width:'100%',justifyContent:'flex-start'}}
            onClick={()=>setSelected({type:'program',id:'program'})}>工具与事实规则</button>
          <div style={{ margin: '12px 0 6px', color: 'var(--muted)', fontSize: 11, letterSpacing: '.08em' }}>全局设置</div>
          <div role="button" tabIndex={0} style={navRowStyle(selected.type === 'global')} onClick={() => setSelected({ type: 'global', id: 'global' })}>
            <div className="row-title" style={{ fontSize: 13 }}>全局补充与名称</div>
          </div>
          <div style={{ margin: '12px 0 6px', color: 'var(--muted)', fontSize: 11, letterSpacing: '.08em' }}>LLM 模块</div>
          {moduleItems.map((item) => {
            const active = selected.type === 'module' && selected.id === item.id;
            return <div key={item.id} role="button" tabIndex={0} style={navRowStyle(active)} onClick={() => setSelected({ type: 'module', id: item.id })}>
              <div className="row-title" style={{ fontSize: 13 }}>{item.name}</div>
              {String(draft.personaModulePrompts[item.id] || '').trim() && <div className="row-sub">已自定义</div>}
            </div>;
          })}
        </div>
      </div>

      <div className="stack">
        <div className="card">
          <div className="card-head"><span className="card-title">{activeTitle}</span><span className="chip">{eyebrow}</span></div>
          <div className="note">{activeSection?.description || activeModule?.description || (program
            ? '推图条件、PP 计算和成绩查询的参数来自本轮开放的工具。修改人格不会替换这些说明。下方是程序提供的知识和事实规则。'
            : '机器人名称与跨场景人格补充。')}</div>
          {activeModule && <div className="kv"><span>注入方式</span><b style={{ fontWeight: 500, textAlign: 'right' }}>{activeModule.injectionMethod}</b></div>}
          {activeModule && <div className="kv"><span>人格注入</span><b>{activeModule.usesPippi ? '注入 Pippi 人格' : '独立任务提示'}</b></div>}
          {activeModule?.toolsPossible && <div className="kv"><span>工具</span><b>可能使用工具</b></div>}
          {activeSection&&<div className="kv"><span>当前来源</span><b>{sectionOverridden?'本机自定义':'程序内置'}</b></div>}
          {(program||shared||activeSection?.id==='coreIdentity')&&<div style={{marginTop:12}}>
            {program?<><button className="btn btn-ghost" disabled={dirty||!onNavigate} onClick={()=>onNavigate('agent',{tab:'tools'})}>在 Agent 查看工具和参数</button>
              {dirty&&<span className="note"> 请先保存当前修改。</span>}</>
              :<button className="btn btn-sm btn-ghost" onClick={()=>setSelected({type:'program',id:'program'})}>查看工具与事实规则</button>}
          </div>}
        </div>

        {program&&catalog.programSections?.map(item=><div className="card" key={item.id}>
          <details><summary>{item.title} · 只读</summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{item.content}</pre></details>
        </div>)}

        {activeSection && <div className="card">
          <div className="card-head"><span className="card-title">{shared?'说话习惯':'人格内容'}</span>{sectionOverridden && <button type="button" className="btn btn-sm btn-ghost" onClick={() => resetSection(activeSection.id)}>恢复内置版本</button>}</div>
          <div className="field">
            <label htmlFor="persona-section-text">{activeSection.title}</label>
            <textarea
              id="persona-section-text"
              rows={shared?6:16}
              spellCheck={false}
              value={sectionOverridden ? draft.personaPromptSections[activeSection.id] : activeSection.defaultContent}
              onChange={(event) => editSection(activeSection.id, event.target.value)}
            />
          </div>
          <div className="note">保存后从下一次请求生效。恢复内置版本只影响当前这一项。</div>
        </div>}

        {(program||shared||activeSection?.id==='coreIdentity')&&<PreviousPersona count={catalog.archived}/>}

        {activeModule && <div className="card">
          <div className="card-head"><span className="card-title">{activeModule.editableLabel}</span>{String(draft.personaModulePrompts[activeModule.id] || '').trim() && <button type="button" className="btn btn-sm btn-ghost" onClick={() => resetModule(activeModule.id)}>清除补充</button>}</div>
          <div className="field">
            <label>模块人格补充</label>
            <textarea
              rows="7"
              spellCheck={false}
              placeholder="留空表示不增加模块专属人格补充。"
              value={draft.personaModulePrompts[activeModule.id] || ''}
              onChange={(event) => editModule(activeModule.id, event.target.value)}
            />
          </div>
          <div className="note">只追加到此模块。严格 JSON、事实边界和输出结构仍有代码侧校验；但自定义文本仍可能影响模型行为，请谨慎修改。</div>
        </div>}

        {selected.type === 'global' && <div className="card">
          <div className="card-head"><span className="card-title">全局人格补充</span></div>
          <div className="note">这里可以补充 pippi 的表达习惯。身份和权限仍按原设置执行。</div>
          <div className="field"><label>机器人名称</label><input value={draft.botNames} onChange={(event) => updateDraft({ botNames: event.target.value })} placeholder="多个名称用英文逗号分隔" /></div>
          <div className="field"><label>跨场景人格补充</label><textarea rows="10" spellCheck={false} value={draft.personalityPrompt} onChange={(event) => updateDraft({ personalityPrompt: event.target.value })} /></div>
          <div className="card-head">
            <button type="button" className="btn btn-sm" disabled={dirty || saving} onClick={saveBaseline}>将已保存的补充设为基线</button>
            <button type="button" className="btn btn-sm" disabled={saving || dirty || typeof settings.baselinePersonalityPrompt !== 'string'}
              onClick={() => updateDraft({ personalityPrompt: settings.baselinePersonalityPrompt })}>从基线载入草稿</button>
          </div>
          <div className="note">{baselineSaved ? '基线已保存。' : '载入基线后检查草稿，保存后才会生效。'}</div>
          <div className="note">普通对话和节能对话都会保留这段原文。能否看图、调用工具取决于当前模型和开关。画像和审核使用各自的模块补充。</div>
        </div>}

        <div className="card">
          <div className="card-head"><span className="card-title">实际整理调用</span><span className="muted" style={{ fontSize: 12 }}>{visibleCalls.length} 条 · 重启后清空</span></div>
          {visibleCalls.length === 0 ? <div className="note">
            {loading ? '正在读取调用记录…' : activeModule ? '这个模块还没有捕获到调用。触发一次对应功能后刷新即可查看。' : '暂无模型调用快照。'}
          </div> : <>
            <div className="rows" style={{ maxHeight: 220, overflowY: 'auto' }}>
              {visibleCalls.map((call) => <div
                key={call.id}
                role="button"
                tabIndex={0}
                style={navRowStyle(selectedCall?.id === call.id)}
                onClick={() => setSelectedCallId(call.id)}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, alignItems: 'center' }}>
                  <div className="row-title" style={{ fontSize: 13 }}>{call.purpose || call.moduleName}</div>
                  <span className={'chip' + (call.status === 'ok' ? ' chip--mint' : call.status === 'running' ? ' chip--amber' : '')}>{call.status === 'ok' ? '完成' : call.status === 'running' ? '运行中' : '失败'}</span>
                </div>
                <div className="row-sub">{new Date(call.at).toLocaleString('zh-CN')}</div>
              </div>)}
            </div>

            {selectedCall && <div style={{ marginTop: 14, borderTop: '1px solid var(--line)', paddingTop: 12 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                <span className="chip">{selectedCall.provider || 'provider 未知'} / {selectedCall.model || 'model 未知'}</span>
                <span className="chip">{selectedCall.durationMs ? `${selectedCall.durationMs} ms` : selectedCall.status}</span>
                {selectedCall.truncated && <span className="chip chip--amber">快照已截断</span>}
              </div>
              {(selectedCall.messages || []).map((message, index) => <details key={`${selectedCall.id}-${index}`} open={message.role === 'system' && index === 0} style={{ marginBottom: 8 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 12 }}>{message.role} · {message.truncated ? '内容已截断' : `${String(message.content || '').length.toLocaleString()} 字符`}</summary>
                <pre style={{ maxHeight: 240, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap', color: 'var(--soft)' }}>{message.content || '（空内容）'}</pre>
              </details>)}
              {selectedCall.tools && selectedCall.tools !== '[]' && <details style={{ marginBottom: 8 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 12 }}>可用工具 schema</summary>
                <pre style={{ maxHeight: 240, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap' }}>{selectedCall.tools}</pre>
              </details>}
              {selectedCall.response?.toolCalls && selectedCall.response.toolCalls !== '[]' && <details open style={{ marginBottom: 8 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 12 }}>模型返回的工具调用</summary>
                <pre style={{ maxHeight: 240, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap' }}>{selectedCall.response.toolCalls}</pre>
              </details>}
              {selectedCall.response?.content && <details style={{ marginBottom: 8 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 12 }}>模型输出 · {String(selectedCall.response.content).length.toLocaleString()} 字符</summary>
                <pre style={{ maxHeight: 240, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap' }}>{selectedCall.response.content}</pre>
              </details>}
              <details style={{ marginBottom: 8 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 12 }}>请求参数与用量</summary>
                <pre style={{ fontSize: 11, whiteSpace: 'pre-wrap' }}>{JSON.stringify({
                  toolChoice: selectedCall.toolChoice,
                  responseFormat: selectedCall.responseFormat,
                  finishReason: selectedCall.response?.finishReason,
                  usage: selectedCall.response?.usage,
                }, null, 2)}</pre>
              </details>
              {selectedCall.error && <pre style={{ color: 'var(--red)', fontSize: 11, whiteSpace: 'pre-wrap' }}>{selectedCall.error}</pre>}
              {relatedTrace && <details style={{ marginBottom: 8 }}>
                <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 12 }}>工具执行时间线 · {toolEvents.length} 个事件</summary>
                {toolEvents.length ? toolEvents.map((event) => <div key={event.id} style={{ marginTop: 8 }}>
                  <b style={{ fontSize: 12 }}>{event.name}</b>
                  <pre style={{ fontSize: 11, whiteSpace: 'pre-wrap', color: 'var(--muted)' }}>{JSON.stringify(event.data || {}, null, 2)}</pre>
                </div>) : <div className="note">该请求追踪中没有工具执行事件。</div>}
              </details>}
              {!selectedCall.requestId && <div className="note">该调用不属于 QQ 请求追踪；可查看模型返回的工具调用，但没有独立工具执行时间线。</div>}
            </div>}
          </>}
          <div className="note" style={{ marginTop: 12 }}>请求快照最多保留最近 32 次、只在当前进程内存中；图片/音频载荷与推理过程不记录，提示词文本会做密钥脱敏。</div>
        </div>
      </div>
    </div>
  </>;
}
