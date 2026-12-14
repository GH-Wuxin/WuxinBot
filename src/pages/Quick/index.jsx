import React, { useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  AudioLines,
  Bookmark,
  BrainCircuit,
  ChevronRight,
  Cpu,
  Disc3,
  Gauge,
  Heart,
  Layers3,
  Plug,
  Radio,
  Search,
  Server,
  Settings2,
  Sun,
  UserRound,
} from 'lucide-react';
import { api, apiUrl } from '../../lib/api.js';
import { usePollingResource } from '../../app/polling.js';
import {
  useConsole,
  Block,
  Row,
  Loading,
  Badge,
  Toggle,
  Tabs,
  SearchField,
  Drawer,
  More,
  Empty,
  duration,
  format,
} from '../../components/layout/controls.jsx';
import { useResource, modes, origins, time } from '../Agent/shared.jsx';
import { Overview } from './Overview.jsx';
import { Agent, Timeline, Groups, ReplyDetails, GroupDrawer, useGroupEditor } from './Records.jsx';
import { Studio } from './Studio.jsx';

function Pippi() {
  const { db, initial, setOverlay, go } = useConsole();
  const [selected, choose] = useState('recent');
  const [group, select] = useState(initial.groupId);
  const r = db.groups.find((g) => g.groupId === group) || db.groups[0];
  const resource = useResource(
    r ? '/api/pippi/overview?' + new URLSearchParams({ groupId: r.groupId }) : '',
    15000
  );
  const s = resource.data?.selected,
    self = resource.data?.self;
  if (!r)
    return (
      <Block title="还没有配置群聊" actions={<More onClick={() => go('groups', {}, true)}>添加群聊</More>} />
    );
  const open = (tab, params = {}) => go('pippi', { groupId: r.groupId, tab, ...params }, true);
  const show = (id) => go('agent', { requestId: id, groupId: r.groupId }, true);
  const actions = s?.latestActions || [];
  return (
    <div className="stack">
      <div className="split">
        <Tabs
          aria="查看 Pippi"
          options={[
            ['recent', '此刻'],
            ['people', '人际关系'],
            ['memory', '记忆与经历'],
          ]}
          value={selected}
          set={choose}
        />
        <select aria-label="查看群聊" value={r.groupId} onChange={(e) => select(e.target.value)}>
          {db.groups.map((g) => (
            <option key={g.groupId} value={g.groupId}>
              {g.name || g.groupId}
            </option>
          ))}
        </select>
      </div>
      <div className="directPaths">
        {[
          ['room', '群聊感知'],
          ['turns', '接话记录'],
          ['activity', '自主活动'],
        ].map(([tab, name]) => (
          <button key={tab} onClick={() => open(tab)}>
            {name}
            <ChevronRight size={14} />
          </button>
        ))}
      </div>
      <Loading resource={resource}>
        {s && self && (
          <>
            {selected === 'recent' && (
              <>
                <section className="mood">
                  <div>
                    <div className="eyebrow">
                      <Heart size={16} />
                      当前心情
                    </div>
                    <h2>{self.mood?.label || '尚无记录'}</h2>
                    <p>{self.mood?.reason}</p>
                    {self.moodSources?.[0] && (
                      <button className="btn" onClick={() => show(self.moodSources[0])}>
                        查看原消息
                        <ArrowUpRight size={15} />
                      </button>
                    )}
                  </div>
                  <div className="roomstatus">
                    <div className="rs-head">
                      <span>
                        <AudioLines size={17} />
                        {r.name || r.groupId}
                      </span>
                      <Badge tone={r.enabled ? 'green' : 'normal'}>
                        {r.enabled ? modes[r.mode] : '已停用'}
                      </Badge>
                    </div>
                    {actions.length ? (
                      <div className="rs-track">
                        {actions
                          .slice()
                          .reverse()
                          .map((m, i) => (
                            <button onClick={() => show(m.requestId)} key={m.id} title={m.text}>
                              <span className="rs-index">{i + 1}</span>
                              <span>{origins[m.title] || m.title}</span>
                              <small>{time(m.createdAt)}</small>
                            </button>
                          ))}
                      </div>
                    ) : (
                      <small>暂无发送记录</small>
                    )}
                  </div>
                </section>
                <div className="cols">
                  <Block title="最近在意" actions={<More onClick={() => open('life')}>查看经历</More>}>
                    {self.focus.map((f) => (
                      <Row key={f.id} title={f.text} icon={Bookmark} sub={time(f.createdAt)} />
                    ))}
                    {self.localFocus?.map((text, i) => (
                      <Row key={i} title={text} sub="本群观察" />
                    ))}
                    {!self.focus.length && !self.localFocus?.length && <Empty />}
                  </Block>
                  <Block
                    title="本群参与方式"
                    actions={
                      <More onClick={() => setOverlay({ type: 'room', id: String(r.groupId) })}>调整</More>
                    }
                  >
                    <Row
                      title="回复模式"
                      action={<b>{r.enabled ? modes[s.participation?.mode || r.mode] : '本群已停用'}</b>}
                    />
                    <Row title="随机发图" action={<b>{r.randomImageEnabled ? '已开启' : '已关闭'}</b>} />
                    <Row title="Pippi 生图" action={<b>{r.pippiDrawEnabled ? '已开启' : '已关闭'}</b>} />
                  </Block>
                </div>
              </>
            )}
            {selected !== 'people' ? (
              <Block title="最近经历" actions={<More onClick={() => open('life')} />}>
                {s.experiences.map((e) => (
                  <Row
                    key={e.id}
                    title={e.fact}
                    sub={time(e.createdAt) + ' · ' + (e.scope === 'public' ? '公开' : '本群')}
                  />
                ))}
                {!s.experiences.length && <Empty />}
              </Block>
            ) : (
              <Block title="最近来往">
                {s.people.map((p) => (
                  <Row
                    key={p.userId}
                    icon={UserRound}
                    title={p.nickname || p.userId}
                    sub={p.userId}
                    action={<More onClick={() => open('people', { userId: p.userId })}>查看关系</More>}
                  />
                ))}
              </Block>
            )}
          </>
        )}
      </Loading>
    </div>
  );
}

function Runtime() {
  const { go, openQQ } = useConsole();
  const bridge = window.desktop?.runtime;
  const state = usePollingResource(() => bridge.getState(), 5000, { enabled: Boolean(bridge) });
  if (!bridge) return <Empty text="请在 WuxinBot Desktop 里查看本机进程" />;
  const rows = state.data?.processes || [];
  const groups = [...new Set(rows.map((p) => p.group))];
  const labels = {
    running: '运行中',
    starting: '启动中',
    conflict: '端口占用',
    unready: '尚未就绪',
    stopped: '已停止',
    missing: '路径不存在',
  };
  return (
    <Loading resource={state}>
      <div className="stack">
        <div className="split">
          <h2>
            {rows.filter((p) => p.status === 'running').length} / {rows.length} 个服务运行中
          </h2>
          <button className="btn" onClick={() => go('runtime', {}, true)}>
            <Settings2 size={15} />
            进程配置与启停
          </button>
        </div>
        <div className="cols">
          {groups.map((group) => (
            <Block title={group || '其他'} key={group}>
              {rows
                .filter((p) => p.group === group)
                .map((p) => (
                  <Row
                    key={p.id}
                    icon={Server}
                    title={p.label}
                    sub={[p.port && '端口 ' + p.port, p.source === 'external' && '外部进程']
                      .filter(Boolean)
                      .join(' · ')}
                    action={
                      <>
                        {p.id === 'napcat' && (
                          <button className="inline" onClick={openQQ}>
                            QQ 账号
                          </button>
                        )}
                        <Badge tone={p.status === 'running' ? 'green' : 'orange'}>
                          {labels[p.status] || p.status}
                        </Badge>
                      </>
                    }
                  />
                ))}
            </Block>
          ))}
        </div>
      </div>
    </Loading>
  );
}

function Settings() {
  const { theme, setTheme, motion, setMotion, go, setOverlay, openQQ } = useConsole();
  return (
    <div className="stack">
      <Block title="外观与操作">
        <Row
          title="主题"
          icon={Sun}
          action={
            <Tabs
              options={[
                ['light', '浅色'],
                ['dark', '深色'],
              ]}
              value={theme}
              set={setTheme}
            />
          }
        />
        <Row
          title="界面动效"
          sub="按钮回弹、选中项滑动和打击圈反馈。跟随系统的减少动态效果设置。"
          icon={AudioLines}
          action={<Toggle label="界面动效" value={motion} onChange={setMotion} />}
        />
        <Row
          title="快速搜索"
          sub="查找页面、功能、群聊、成员和最近消息"
          icon={Search}
          action={
            <button className="btn" onClick={() => setOverlay({ type: 'search' })}>
              Ctrl K
            </button>
          }
        />
      </Block>
      <Block title="常用设置">
        <Row title="模型与节能模式" icon={Cpu} action={<More onClick={() => go('model')}>管理</More>} />
        <Row title="QQ 账号" icon={UserRound} action={<More onClick={openQQ}>账号管理</More>} />
        <Row title="人设" icon={Heart} action={<More onClick={() => go('persona')}>编辑</More>} />
        <Row title="本地服务" icon={Layers3} action={<More onClick={() => go('runtime')}>运行控制</More>} />
      </Block>
    </div>
  );
}

function ModelControls() {
  const { energy, llm, busy, model, go, saveFlag } = useConsole();
  return (
    <>
      <Row
        title="全局 LLM"
        sub="控制聊天、生图和后台模型任务。关闭后保留基础指令。"
        icon={BrainCircuit}
        action={
          <Toggle value={llm} onChange={(v) => saveFlag('llmEnabled', v)} disabled={busy} label="启用模型" />
        }
      />
      <Row title="当前模型" icon={Cpu} action={<More onClick={() => go('model', {}, true)}>{model}</More>} />
      <Row
        title="节能模式"
        sub="使用精简人格，保留共用语气和表情。"
        icon={Gauge}
        action={
          <Toggle
            value={energy}
            onChange={(v) => saveFlag('tokenSavingMode', v)}
            disabled={busy}
            label="节能模式"
          />
        }
      />
    </>
  );
}

function Model() {
  const { go, llm, setOverlay, qq, oneBot } = useConsole();
  return (
    <div className="stack">
      <Block
        title="模型"
        actions={<Badge tone={llm ? 'green' : 'normal'}>{llm ? '已启用' : '已关闭'}</Badge>}
      >
        <ModelControls />
      </Block>
      <Block title="连接">
        <Row
          title="集成与身份"
          sub="自动探测、连接设置、账号与回调"
          icon={Plug}
          action={<More onClick={() => go('integrations')}>管理</More>}
        />
        <Row
          title="QQ · OneBot"
          sub={qq?.status.detail || (oneBot?.connected ? '已连接' : '未连接')}
          icon={Radio}
          action={<More onClick={() => setOverlay({ type: 'connection' })}>检查连接</More>}
        />
        <Row title="外部服务" icon={Server} action={<More onClick={() => go('runtime')}>运行控制</More>} />
      </Block>
    </div>
  );
}

function Diagnostics({ connection }) {
  const { db, go, qq, oneBot, setOverlay, error } = useConsole();
  const [pending, wait] = useState(false),
    [problem, fail] = useState('');
  const health = useResource('/api/health', 5000);
  const transport = qq?.transport || health.data?.onebot || oneBot || {};
  const status = (value) => (value == null ? '未知' : value ? '正常' : '异常');
  async function connect() {
    wait(true);
    fail('');
    try {
      await api('/api/onebot/connect', { method: 'POST', timeoutMs: 15000 });
      health.refresh();
      qq?.refresh();
    } catch (err) {
      fail(err.message);
    } finally {
      wait(false);
    }
  }
  return (
    <Drawer title={connection ? 'OneBot 连接' : '模型状态'} compact close={() => setOverlay(null)}>
      {(problem || error || health.error) && <div role="alert">{problem || error || health.error}</div>}
      {connection ? (
        <>
          <p>{qq?.status.detail}</p>
          <Row
            title="WebSocket"
            action={<b>{status(transport.transportConnected ?? transport.connected)}</b>}
          />
          <Row title="HTTP 接口" action={<b>{status(transport.apiReachable)}</b>} />
          <Row title="最近心跳" action={<b>{time(transport.lastHeartbeatAt)}</b>} />
          <Row title="本地服务" action={<More onClick={() => go('runtime')}>运行控制</More>} />
          <Row title="连接配置" action={<More onClick={() => go('integrations')}>集成</More>} />
          <button className="btn full" disabled={pending} onClick={connect}>
            {pending ? '正在连接…' : '重新连接 OneBot'}
          </button>
        </>
      ) : (
        <>
          <ModelControls />
          <Row title="今日模型请求" action={<b>{format(db.usageStats?.today?.requests)} 次</b>} />
          <Row title="模型平均延迟" action={<b>{duration(health.data?.llm?.avgLatencyMs)}</b>} />
          <button className="btn full" onClick={() => go('model', {}, true)}>
            模型设置 <ArrowUpRight size={15} />
          </button>
        </>
      )}
    </Drawer>
  );
}

function Osu() {
  const { db, go } = useConsole();
  const [q, type] = useState('');
  const status = useResource('/api/osu/status', 15000);
  const people = new Map((db.users || []).map((u) => [String(u.userId), u.nickname]));
  const list = (status.data?.bindings || []).filter((b) =>
    [b.username, b.id, b.qq, people.get(String(b.qq))]
      .join(' ')
      .toLowerCase()
      .includes(q.trim().toLowerCase())
  );
  return (
    <Block
      title="玩家绑定"
      actions={<SearchField value={q} onChange={type} placeholder="搜索昵称、QQ 或玩家名" />}
    >
      <Loading resource={status}>
        {list.map((b) => (
          <Row
            key={b.qq}
            icon={Disc3}
            title={[b.username, people.get(String(b.qq))].filter(Boolean).join(' · ') || b.qq}
            sub={'QQ ' + b.qq + ' · osu! ' + (b.id || '未解析')}
            action={
              b.id ? (
                <More onClick={() => go('osu', { playerId: b.id, username: b.username }, true)}>
                  玩家档案
                </More>
              ) : null
            }
          />
        ))}
        {!list.length && <Empty />}
        <button className="btn full" onClick={() => go('osu', {}, true)}>
          查找玩家与管理绑定
          <ArrowRight size={15} />
        </button>
      </Loading>
    </Block>
  );
}

function Images() {
  const { db } = useConsole();
  const stats = useResource('/api/random-image', 15000);
  const [file, choose] = useState(null),
    [tab, change] = useState('gallery');
  const { saving, update, error } = useGroupEditor();
  const recent = stats.data?.recent || [];
  const files = [...new Set(recent.map((m) => m.file).filter(Boolean))];
  const src = (f) => apiUrl('/api/random-image/file?name=' + encodeURIComponent(f));
  const index = files.indexOf(file);
  return (
    <div className="stack">
      <div className="split">
        <Tabs
          options={[
            ['gallery', '图片预览'],
            ['room', '发送范围'],
            ['log', '发送记录'],
          ]}
          value={tab}
          set={change}
        />
        <small>图池 {stats.data?.pool?.count ?? '—'} 张 · 展示最近发送的图片</small>
      </div>
      {error && <p role="alert">{error}</p>}
      <Loading resource={stats}>
        {tab === 'gallery' ? (
          <section className="gallery">
            {files.map((name, i) => (
              <button key={name} onClick={() => choose(name)} aria-label={'查看图片 ' + (i + 1)}>
                <img src={src(name)} loading="lazy" alt={name} />
              </button>
            ))}
            {!files.length && <Empty text="还没有发送过图片" />}
          </section>
        ) : tab === 'room' ? (
          <Block title="随机发图">
            {db.groups.map((r) => (
              <Row
                key={r.groupId}
                title={r.name || r.groupId}
                sub={r.enabled ? modes[r.mode] : '群聊已停用'}
                action={
                  <Toggle
                    disabled={saving}
                    label={(r.name || r.groupId) + '随机发图'}
                    value={!!r.randomImageEnabled}
                    onChange={(randomImageEnabled) => update(r, { randomImageEnabled })}
                  />
                }
              />
            ))}
          </Block>
        ) : (
          <Block title="最近发送">
            {recent.map((item, i) => (
              <Row
                key={i}
                title={item.groupName || item.groupId}
                sub={time(item.at)}
                action={
                  <button onClick={() => choose(item.file)}>
                    <img width="56" height="56" loading="lazy" src={src(item.file)} alt={item.file} />
                  </button>
                }
              />
            ))}
            {!recent.length && <Empty />}
          </Block>
        )}
      </Loading>
      {index >= 0 && (
        <Drawer title={'图片 ' + (index + 1) + ' / ' + files.length} compact close={() => choose(null)}>
          <img className="fullimage" alt={file} src={src(file)} />
          <div className="split">
            <button className="btn" onClick={() => choose(files[(index + files.length - 1) % files.length])}>
              上一张
            </button>
            <button className="btn" onClick={() => choose(files[(index + 1) % files.length])}>
              下一张
            </button>
          </div>
        </Drawer>
      )}
    </div>
  );
}

const pages = {
  overview: Overview,
  groups: Groups,
  pippi: Pippi,
  logs: Timeline,
  agent: Agent,
  persona: Studio,
  randomImages: Images,
  runtime: Runtime,
  model: Model,
  settings: Settings,
  osu: Osu,
};
export function QuickPage() {
  const { page } = useConsole();
  const Page = pages[page];
  return <Page />;
}
export function QuickPanels() {
  const { overlay } = useConsole();
  switch (overlay?.type) {
    case 'room':
      return <GroupDrawer />;
    case 'detail':
      return <ReplyDetails />;
    case 'llm':
    case 'connection':
      return <Diagnostics connection={overlay.type === 'connection'} />;
    default:
      return null;
  }
}
