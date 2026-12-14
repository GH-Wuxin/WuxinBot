import React, { useState, useEffect, useRef } from 'react';
import { BookOpen, Bookmark, ChevronRight, LockKeyhole, PencilLine, RotateCcw, ScanText } from 'lucide-react';
import {
  useConsole,
  Block,
  Badge,
  Tabs,
  Row,
  More,
  Drawer,
  Empty,
  SearchField,
  Loading,
} from '../../components/layout/controls.jsx';
import { api } from '../../lib/api.js';
import { readPersonaCatalog } from '../../app/resources.js';
import { usePollingResource } from '../../app/polling.js';

const length = (s) => Array.from(s).length.toLocaleString('en-US');
const groups = {
  sections: [
    ['身份与表达', ['coreIdentity', 'sharedVoice', 'analysisPersona']],
    ['对话场景', ['sceneCasual', 'sceneOsuAnalysis', 'sceneCommand', 'sceneSerious']],
    ['对话形态', ['casualGroupGuide', 'casualAnswerGuide', 'casualFormGuide']],
    ['可选补充', ['communityBanter', 'socialCasualGuide', 'replyLengthGuide']],
  ],
  modules: [
    [
      '聊天与工具',
      ['conversation', 'conversation_saving', 'agent_tools', 'pippi_activity', 'recommendation_filter'],
    ],
    ['osu! 分析', ['osu_sections', 'osu_conclusion', 'osu_review', 'osu_repair', 'osu_one_line']],
    ['画像与记忆', ['player_profile', 'group_profile', 'relationship_profile', 'group_summary']],
    ['审核与其他', ['social_gate', 'reply_gate', 'moderation', 'reply_rewrite', 'level_up', 'general']],
  ],
};

const formatTitle = (t) => t.replace('（默认关闭）', '').replace('（闲聊与任务共用）', '');
const heading = (s) => s.startsWith('【') && s.endsWith('】') && s.length < 40;

function Reader({ text, empty }) {
  const ref = useRef(null);
  const blocks = text.split('\n');
  const titles = blocks.filter(heading);
  return (
    <>
      {titles.length > 1 && (
        <div className="anchors">
          {titles.map((line, i) => (
            <button
              key={i}
              onClick={() => {
                const doc = ref.current,
                  el = doc.querySelectorAll('h3')[i];
                doc.scrollTop += el.getBoundingClientRect().top - doc.getBoundingClientRect().top - 15;
                el.focus({ preventScroll: true });
              }}
            >
              {line.slice(1, -1)}
            </button>
          ))}
        </div>
      )}
      <article className="document" ref={ref} tabIndex={0} aria-label="提示词正文">
        {!text ? (
          <Empty text={empty} />
        ) : (
          blocks.map((line, i) =>
            heading(line) ? (
              <h3 tabIndex={-1} key={i}>
                {line.slice(1, -1)}
              </h3>
            ) : line ? (
              <p key={i}>{line}</p>
            ) : (
              <div className="blankline" key={i} />
            )
          )
        )}
      </article>
    </>
  );
}

function Samples({ close }) {
  const { db } = useConsole();
  const [saving, setMode] = useState(false);
  const [groupId, choose] = useState(String(db.groups?.[0]?.groupId || ''));
  const [text, show] = useState(''),
    [error, fail] = useState('');
  useEffect(() => {
    if (!groupId) return;
    const controller = new AbortController();
    show('');
    fail('');
    // The server's preview-only branch assembles the prompt without creating a
    // model session, running a tool or adding this message to the conversation.
    api('/api/sandbox', {
      method: 'POST',
      signal: controller.signal,
      body: {
        groupId,
        saving,
        isolated: true,
        callLlm: false,
        atBot: true,
        text: '早上好',
        useMemory: false,
        useGroupProfile: false,
        useRelationship: false,
        allowQueries: false,
      },
    })
      .then((result) => {
        const messages = JSON.parse(result.promptPreview);
        const system = messages.find((m) => m.role === 'system')?.content;
        if (typeof system !== 'string') throw new Error('未返回系统提示词');
        if (!controller.signal.aborted) show(system);
      })
      .catch((err) => {
        if (!controller.signal.aborted) fail(err.message);
      });
    return () => controller.abort();
  }, [groupId, saving]);
  return (
    <Drawer title="对话组装示例" wide close={close}>
      <div className="split">
        <Tabs
          options={[
            [false, '普通模式'],
            [true, '节能模式'],
          ]}
          value={saving}
          set={setMode}
        />
        <small>{length(text)} 字符</small>
      </div>
      <div className="sample-source">
        <select aria-label="组装示例群" value={groupId} onChange={(e) => choose(e.target.value)}>
          {db.groups.map((g) => (
            <option key={g.groupId} value={g.groupId}>
              {g.name || g.groupId}
            </option>
          ))}
        </select>
        <p>用已保存的设置和一句「@Pippi 早上好」在空白沙盒组装。仅在本机显示，不调用模型，不读取聊天记录。</p>
      </div>
      {!groupId ? (
        <Empty text="请先添加一个群聊" />
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <pre className="sample-system">{text || '正在组装…'}</pre>
      )}
    </Drawer>
  );
}
function Sheet({ data, tab, saved, selected, select, draft, setDraft }) {
  const { db, saveSettings, toast } = useConsole();
  const [saving, lock] = useState(false),
    [error, fail] = useState('');
  const [q, search] = useState(''),
    [editing, edit] = useState(false);
  const list = data[tab],
    item = list.find((t) => t.id === selected[tab]) || list[0];
  const key = tab + '/' + item.id;
  const value = draft[key] ?? saved[key] ?? item.defaultContent;
  const isChanged = value !== (saved[key] ?? item.defaultContent);
  const custom = saved[key] !== undefined && saved[key] !== item.defaultContent;
  const readOnly = tab === 'program';
  const buckets = groups[tab] || [[tab === 'global' ? '全局设置' : '程序提供', list.map((i) => i.id)]];
  const ids = new Set(buckets.flatMap((g) => g[1]));
  const unlisted = list.filter((i) => !ids.has(i.id));
  const all = unlisted.length ? [...buckets, ['其他', unlisted.map((i) => i.id)]] : buckets;
  const visible = all
    .map(([label, keys]) => [
      label,
      keys
        .map((k) => list.find((i) => i.id === k))
        .filter((r) => r && r.title.toLowerCase().includes(q.toLowerCase().trim())),
    ])
    .filter(([, items]) => items.length);
  function choose(id) {
    select((s) => ({ ...s, [tab]: id }));
    edit(false);
    fail('');
  }
  function update(text) {
    setDraft((p) => ({ ...p, [key]: text }));
  }
  async function save() {
    if (saving) return;
    lock(true);
    fail('');
    try {
      let patch;
      if (tab === 'global') {
        patch = { [item.id === 'names' ? 'botNames' : 'personalityPrompt']: value };
      } else {
        const field = tab === 'sections' ? 'personaPromptSections' : 'personaModulePrompts';
        const changes = { ...db.settings[field] };
        if (value === item.defaultContent) delete changes[item.id];
        else changes[item.id] = value;
        patch = { [field]: changes };
      }
      await saveSettings(patch);
      setDraft((old) => {
        const next = { ...old };
        delete next[key];
        return next;
      });
      edit(false);
      toast('已保存「' + item.title + '」');
    } catch (err) {
      fail(err.message);
    } finally {
      lock(false);
    }
  }
  const category = readOnly
    ? '只读'
    : tab === 'modules'
      ? item.usesPippi
        ? '使用 Pippi 人格'
        : '独立任务'
      : item.id === 'sharedVoice' || tab === 'global'
        ? '普通 / 节能'
        : item.id === 'coreIdentity'
          ? '普通对话'
          : '按场景使用';
  const empty =
    tab === 'modules'
      ? '没有额外补充。模块仍会使用自身的任务提示。'
      : item.defaultContent
        ? '这项内容已留空。'
        : tab === 'sections'
          ? '默认关闭，可在编辑时添加内容。'
          : '未填写补充。';
  return (
    <div className="studio-layout">
      <aside className="layerlist panel" aria-label="提示词目录">
        {list.length > 3 && (
          <SearchField
            value={q}
            onChange={search}
            placeholder={tab === 'modules' ? '查找模块' : '查找人格层'}
          />
        )}
        <div className="layers-scroll">
          {visible.map(([label, items]) => (
            <section key={label}>
              <h3>{label}</h3>
              {items.map((r) => {
                const k = tab + '/' + r.id,
                  t = draft[k] ?? saved[k] ?? r.defaultContent,
                  dirty = t !== (saved[k] ?? r.defaultContent);
                return (
                  <button
                    key={r.id}
                    className="layer"
                    data-layer={r.id}
                    aria-pressed={item.id === r.id}
                    onClick={() => choose(r.id)}
                  >
                    <span>{formatTitle(r.title)}</span>
                    {dirty ? (
                      <i title="未保存">●</i>
                    ) : t !== r.defaultContent ? (
                      <small>已修改</small>
                    ) : tab === 'modules' ? (
                      <ChevronRight size={14} />
                    ) : (
                      <small>{t ? length(t) : tab === 'sections' ? '关闭' : '空'}</small>
                    )}
                  </button>
                );
              })}
            </section>
          ))}
          {!visible.length && <Empty text="没有找到对应项" />}
        </div>
      </aside>
      <section key={key} className="panel editor" data-editor={item.id}>
        <div className="split">
          <div className="editor-title">
            <h2>{formatTitle(item.title)}</h2>
            <Badge tone={readOnly ? 'normal' : 'pink'}>{category}</Badge>
          </div>
          {!readOnly && (
            <button className="btn" onClick={() => edit(!editing)}>
              {editing ? <BookOpen size={15} /> : <PencilLine size={15} />}
              {editing ? '阅读' : '编辑'}
            </button>
          )}
        </div>
        <p className="explain">{item.description}</p>
        {tab === 'modules' && (
          <div className="how">
            <b>使用方式</b>
            <p>{item.injectionMethod}</p>
            {item.toolsPossible && <small>本模块可能使用工具。</small>}
          </div>
        )}
        {error && <p role="alert">{error}</p>}
        {editing ? (
          <textarea
            disabled={saving}
            autoFocus
            aria-label={item.title}
            spellCheck={false}
            value={value}
            onChange={(e) => update(e.target.value)}
            placeholder={item.editableLabel || '填写预览内容'}
          />
        ) : (
          <Reader text={value} empty={empty} />
        )}
        <div className="editfoot">
          <small>
            {isChanged
              ? '未保存'
              : custom
                ? '自定义'
                : readOnly
                  ? '程序内置'
                  : tab === 'sections'
                    ? '内置默认值'
                    : tab === 'modules'
                      ? '模块补充'
                      : '当前值'}
            　·　{length(value)} 字符
          </small>
          {!readOnly && (
            <div className="foot-actions">
              {value !== item.defaultContent && (
                <button disabled={saving} className="reset-text" onClick={() => update(item.defaultContent)}>
                  <RotateCcw size={14} />
                  恢复默认
                </button>
              )}
              {isChanged && (
                <button className="btn" onClick={() => update(saved[key] ?? item.defaultContent)}>
                  撤销
                </button>
              )}
              {(editing || isChanged) && (
                <button className="btn fill" disabled={!isChanged || saving} onClick={save}>
                  {saving ? '保存中…' : '保存更改'}
                </button>
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

export function Studio() {
  const { db, go, draft, setDraft } = useConsole();
  const resource = usePollingResource(readPersonaCatalog, 0);
  const [tab, changeTab] = useState('sections'),
    [sample, show] = useState(false);
  const [selected, select] = useState({ sections: 'coreIdentity', modules: 'conversation' });
  const catalog = resource.data;
  if (!catalog) return <Loading resource={resource} />;
  const data = {
    sections: catalog.sections || [],
    modules: (catalog.modules || []).map((m) => ({ ...m, title: m.name, defaultContent: '' })),
    program: (catalog.programSections || []).map((r) => ({
      ...r,
      defaultContent: r.content,
      description: '随程序更新。工具参数以当前会话开放的功能为准。',
    })),
    global: [
      {
        id: 'supplement',
        title: '跨场景人格补充',
        description: '普通对话和节能对话都会使用。',
        defaultContent: '',
      },
      { id: 'names', title: '机器人名称', description: '多个名称之间用英文逗号分隔。', defaultContent: '' },
    ],
  };
  const saved = {
    'global/names': db.settings.botNames || '',
    'global/supplement': db.settings.personalityPrompt || '',
  };
  for (const [id, value] of Object.entries(db.settings.personaPromptSections || {}))
    saved['sections/' + id] = value;
  for (const [id, value] of Object.entries(db.settings.personaModulePrompts || {}))
    saved['modules/' + id] = value;
  const tabs = [
    ['sections', '人格层 ' + data.sections.length],
    ['modules', '模块补充 ' + data.modules.length],
    ['global', '全局设置'],
    ['program', '工具与事实规则'],
    ['memory', '记忆'],
  ];
  return (
    <div className="stack studio">
      <div className="split studio-top">
        <Tabs options={tabs} value={tab} set={changeTab} aria="人设目录" />
        <button className="btn" onClick={() => show(true)}>
          <ScanText size={16} />
          对话组装示例
        </button>
      </div>
      {tab === 'memory' ? (
        <Block title="长期记忆" actions={<More onClick={() => go('memory')} />}>
          {(db.memories || []).slice(0, 6).map((m) => (
            <Row
              title={m.nickname || m.userId}
              sub={m.summary}
              key={m.userId}
              icon={Bookmark}
              action={
                <More onClick={() => go('memory', { userId: m.userId, profileId: m.profileId })}>管理</More>
              }
            />
          ))}
          {!db.memories?.length && <Empty />}
        </Block>
      ) : data[tab]?.length ? (
        <Sheet key={tab} {...{ data, tab, saved, selected, select, draft, setDraft }} />
      ) : (
        <Empty />
      )}
      <div className="source-note">
        <LockKeyhole size={14} />
        只保存当前编辑项。
        <button className="inline" onClick={() => go('persona', {}, true)}>
          查看迁移原文与调用记录
        </button>
      </div>
      {sample && <Samples close={() => show(false)} />}
    </div>
  );
}
