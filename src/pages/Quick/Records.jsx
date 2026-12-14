import React, { useState } from 'react';
import { ArrowRight, ChevronRight, UsersRound } from 'lucide-react';
import { api } from '../../lib/api.js';
import { visibleMessage } from '../../lib/consoleMessages.js';
import { groupSettings } from '../../lib/groupSettings.js';
import { Avatar, groupAvatarUrl } from '../../components/Avatar.jsx';
import {
  Block,
  Drawer,
  Row,
  Badge,
  Loading,
  Toggle,
  Empty,
  Tabs,
  SearchField,
  duration,
  format,
  useConsole,
} from '../../components/layout/controls.jsx';
import { useResource, modes, origins, outcome, time, eventTitle } from '../Agent/shared.jsx';

const idOf = (room) => String(room.groupId);
const roomName = (room) => room.name || room.groupId;
const contains = (query, ...values) => values.join(' ').toLowerCase().includes(query.trim().toLowerCase());

function recent(db) {
  return (db.messages || [])
    .filter((m) => m.role === 'assistant' && visibleMessage(m, db.settings))
    .reverse();
}

function Icon({ room }) {
  if (!room?.groupId || room.groupId === 'private')
    return (
      <span className="roomicon">
        <UsersRound size={16} />
      </span>
    );
  return <Avatar name={roomName(room)} src={groupAvatarUrl(room.groupId)} size={31} className="roomicon" />;
}

export function useGroupEditor() {
  const { refreshState } = useConsole();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  async function update(room, patch) {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const result =
        'pippiDrawEnabled' in patch
          ? await api('/api/groups/' + encodeURIComponent(room.groupId) + '/draw', {
              method: 'PATCH',
              body: patch,
            })
          : await api('/api/groups', { method: 'POST', body: groupSettings(room, patch) });
      await refreshState(result);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }
  return { saving, update, error };
}

export function RoomRows({ list, summary = false }) {
  const { db, setOverlay } = useConsole();
  const { saving, update, error } = useGroupEditor();
  const counts = new Map();
  if (!summary)
    for (const m of db.messages || [])
      if (visibleMessage(m, db.settings))
        counts.set(String(m.groupId), (counts.get(String(m.groupId)) || 0) + 1);
  return (
    <div className="roomrows">
      {error && <p role="alert">{error}</p>}
      {list.map((r) => {
        const select = () => setOverlay({ type: 'room', id: idOf(r) });
        return (
          <div className="roomrow" key={r.groupId}>
            <button onClick={select}>
              <Icon room={r} />
              <div>
                <strong>{roomName(r)}</strong>
                <small>{modes[r.mode] || r.mode}</small>
              </div>
            </button>
            {!summary && (
              <>
                <span title="当前加载的最近消息">近期 {counts.get(idOf(r)) || 0} 条</span>
                <span>{r.pippiDrawEnabled ? '生图已开' : '生图已关'}</span>
              </>
            )}
            <Toggle
              label={roomName(r) + ' 启用状态'}
              value={!!r.enabled}
              disabled={saving}
              onChange={(enabled) => update(r, { enabled })}
            />
            {!summary && (
              <button className="iconbtn" aria-label={'管理' + roomName(r)} onClick={select}>
                <ChevronRight size={17} />
              </button>
            )}
          </div>
        );
      })}
      {!list.length && <Empty text="没有匹配的群聊" />}
    </div>
  );
}

export function Groups() {
  const { db } = useConsole();
  const rooms = db.groups || [];
  const [q, type] = useState(''),
    [kind, filter] = useState('all');
  const enabled = rooms.filter((r) => r.enabled).length;
  const selected = rooms.filter(
    (r) => (kind === 'all' || !!r.enabled === (kind === 'on')) && contains(q, r.name, r.groupId)
  );
  return (
    <Block
      title="群聊列表"
      extra="library"
      actions={<SearchField value={q} onChange={type} placeholder="搜索群名或群号" />}
    >
      <Tabs
        options={[
          ['all', '全部 ' + rooms.length],
          ['on', '已启用 ' + enabled],
          ['off', '已停用 ' + (rooms.length - enabled)],
        ]}
        value={kind}
        set={filter}
      />
      <RoomRows list={selected} />
    </Block>
  );
}

export function GroupDrawer() {
  const { db, overlay, setOverlay, go } = useConsole();
  const { saving, update, error } = useGroupEditor();
  const r = db.groups.find((g) => idOf(g) === overlay.id);
  const actions = recent(db)
    .filter((m) => String(m.groupId) === overlay.id)
    .slice(0, 5);
  return (
    <Drawer title="群聊设置" close={() => setOverlay(null)}>
      {!r ? (
        <Empty text="群聊已移除" />
      ) : (
        <>
          <div className="qqintro">
            <Icon room={r} />
            <div>
              <h3>{roomName(r)}</h3>
              <small>{r.groupId}</small>
            </div>
            <Toggle
              value={!!r.enabled}
              disabled={saving}
              onChange={(enabled) => update(r, { enabled })}
              label="启用此群"
            />
          </div>
          {error && <p role="alert">{error}</p>}
          <Row
            title="回复模式"
            action={
              <select
                value={r.mode}
                disabled={saving}
                aria-label="回复模式"
                onChange={(e) => update(r, { mode: e.target.value })}
              >
                {Object.entries(modes)
                  .filter(([id]) => id !== 'private')
                  .map(([id, label]) => (
                    <option value={id} key={id}>
                      {label}
                    </option>
                  ))}
              </select>
            }
          />
          <Row
            title="Pippi 生图"
            sub="允许群友请求生成或修改图片"
            action={
              <Toggle
                label="Pippi 生图"
                disabled={saving}
                value={!!r.pippiDrawEnabled}
                onChange={(pippiDrawEnabled) => update(r, { pippiDrawEnabled })}
              />
            }
          />
          <Row
            title="随机发图"
            sub="从图池中随机发送图片"
            action={
              <Toggle
                label="随机发图"
                disabled={saving}
                value={!!r.randomImageEnabled}
                onChange={(randomImageEnabled) => update(r, { randomImageEnabled })}
              />
            }
          />
          <button className="btn full" onClick={() => go('groups', { groupId: r.groupId }, true)}>
            群画像、外部 Bot 与发言策略 <ArrowRight size={15} />
          </button>
          <h3 className="sect">本群最近的回复</h3>
          {actions.map((m) => (
            <button key={m.id} className="talk" onClick={() => setOverlay({ type: 'detail', message: m })}>
              <span>
                {m.replyToNickname || origins[m.originModule] || 'Pippi'} · {time(m.createdAt)}
              </span>
              {m.content || '图片或附件'}
            </button>
          ))}
          {!actions.length && <Empty text="暂无回复" />}
        </>
      )}
    </Drawer>
  );
}

export function MessageRows({ items, limit }) {
  const { db, setOverlay } = useConsole();
  const list = items || recent(db).slice(0, limit);
  const runs = useResource(list.length ? '/api/agent/runs' : '', 15000);
  const timings = new Map((runs.data?.items || []).map((r) => [r.id, r.firstMs]));
  const rooms = new Map((db.groups || []).map((r) => [idOf(r), r]));
  return (
    <div className="replies" role="table" aria-label="最近回复">
      <div className="reply labels" role="row">
        {['会话', '回复内容', '来源', '首条耗时', '发送时间', ''].map((k) => (
          <span role="columnheader" key={k}>
            {k}
          </span>
        ))}
      </div>
      {list.map((m) => {
        const room = rooms.get(String(m.groupId)) || {
          groupId: m.groupId,
          name: m.type === 'private' || m.groupId === 'private' ? '私聊' : m.groupId || '未知会话',
        };
        const sent = new Date(m.confirmedAt || m.createdAt);
        const reply = m.replyToNickname || m.replyToUserId;
        const kind = m.originModule;
        return (
          <button key={m.id} className="reply" onClick={() => setOverlay({ type: 'detail', message: m })}>
            <span>
              <Icon room={room} />
              {roomName(room)}
            </span>
            <span className="answered">
              {reply && <span>{reply}</span>}
              {m.deliveryOutcome === 'confirmed_failure' && '发送失败 · '}
              {m.content || '图片或附件'}
            </span>
            <span>
              <span
                className={'mark ' + (kind === 'random_image' ? 'plum' : kind === 'reply' ? 'pink' : 'blue')}
              >
                {origins[kind] || kind || '未知'}
              </span>
            </span>
            <span className="num">{duration(timings.get(m.requestId))}</span>
            <span className="num" title={time(m.confirmedAt || m.createdAt)}>
              {Number.isFinite(+sent) ? sent.toLocaleTimeString('zh-CN', { hour12: false }) : '—'}
            </span>
            <ChevronRight size={15} />
          </button>
        );
      })}
      {!list.length && <Empty />}
    </div>
  );
}

export function Timeline() {
  const { db } = useConsole();
  const [kind, filter] = useState(''),
    [q, type] = useState('');
  const rows = recent(db).filter(
    (m) =>
      (!kind || m.originModule === kind) &&
      contains(q, m.content, m.replyToNickname, m.replyToUserId, m.groupId, origins[m.originModule])
  );
  return (
    <Block
      title="近期回复"
      extra="history timeline"
      actions={<SearchField value={q} onChange={type} placeholder="搜索昵称、群号或回复" />}
    >
      <Tabs
        options={[
          ['', '全部'],
          ['reply', '聊天回复'],
          ['quick_command', '快捷指令'],
          ['random_image', '随机图片'],
        ]}
        set={filter}
        value={kind}
      />
      <MessageRows items={rows} />
    </Block>
  );
}

export function ReplyDetails() {
  const { db, overlay, setOverlay, go } = useConsole();
  const m = overlay.message;
  const requestId = m.requestId || 'out:' + m.id;
  const detail = useResource('/api/agent/runs?id=' + encodeURIComponent(requestId));
  const run = detail.data;
  const receipt = run?.replies?.find((r) => m.sourceMessageId && String(r.id) === String(m.sourceMessageId));
  const source = receipt?.source || m.messageSource;
  const delivery = receipt?.delivery || m.deliveryFacts;
  const name = db.groups.find((g) => idOf(g) === String(m.groupId))?.name;
  const address = delivery?.addressedTo?.join('、') || m.replyToNickname || m.replyToUserId;
  return (
    <Drawer title="回复详情" close={() => setOverlay(null)}>
      <div className="roomname">
        <h3>{name || m.groupId || '私聊'}</h3>
        <Badge tone={m.deliveryOutcome === 'confirmed_success' ? 'green' : 'orange'}>
          {outcome[m.deliveryOutcome] || '无独立回执'}
        </Badge>
      </div>
      <div className="chat">
        {run?.historyId && (
          <div>
            <small>{run.nickname || run.userId}</small>
            <p>{run.text}</p>
          </div>
        )}
        <div className="mine">
          <small>Pippi · {time(m.createdAt)}</small>
          <p>{m.content || '图片或附件'}</p>
        </div>
      </div>
      <div className="info">
        <Row title="来源" action={<b>{origins[m.originModule] || m.originModule || '未知'}</b>} />
        {source?.trigger && (
          <Row
            title="触发者"
            action={
              <b>{source.trigger.nickname || source.trigger.userId || source.trigger.eventId || '未知'}</b>
            }
          />
        )}
        <Row title="发送到" action={<b>{delivery?.destination?.id || m.groupId || '未知'}</b>} />
        <Row
          title="回应对象"
          action={<b>{address || (source?.cause?.audience === 'conversation' ? '整个会话' : '未知')}</b>}
        />
        <Row title="发送原因" sub={source?.cause?.description || '未记录'} />
        <Row title="首条回复" action={<b>{duration(run?.firstMs)}</b>} />
      </div>
      {detail.error && <p role="alert">{detail.error}</p>}
      <button className="btn fill full" onClick={() => go('agent', { requestId }, true)}>
        在 Agent 查看执行过程
        <ArrowRight size={15} />
      </button>
    </Drawer>
  );
}

export function Agent() {
  const { go, initial } = useConsole();
  const [selected, select] = useState(initial.requestId),
    [query, type] = useState('');
  const [tab, pick] = useState('steps');
  const list = useResource('/api/agent/runs', 10000);
  const items = (list.data?.items || []).filter((r) =>
    contains(query, r.text, r.nickname, r.reason, r.groupId)
  );
  const id = items.find((r) => r.id === selected)?.id || items[0]?.id;
  const detail = useResource(id ? '/api/agent/runs?id=' + encodeURIComponent(id) : '', 5000);
  const run = detail.data;
  return (
    <div className="cols agent">
      <Block title="运行记录" actions={<small>{items.length} 条</small>}>
        <SearchField value={query} onChange={type} placeholder="搜索消息或昵称" />
        <Loading resource={list}>
          <div className="loglist">
            {items.map((r) => (
              <button key={r.id} aria-pressed={r.id === id} onClick={() => select(r.id)}>
                <div className="split">
                  <strong>{r.nickname || r.userId || 'Pippi'}</strong>
                  <small>{duration(r.firstMs)}</small>
                </div>
                <span>{r.text || r.reason || '正在处理'}</span>
                <small>{time(r.at)}</small>
              </button>
            ))}
            {!items.length && <Empty />}
          </div>
        </Loading>
      </Block>
      <section className="panel inspect">
        <div className="directPaths">
          <button onClick={() => go('agent', { requestId: id }, true)}>本轮详情</button>
          <button onClick={() => go('agent', { tab: 'sandbox' }, true)}>对话沙盒</button>
          <button onClick={() => go('agent', { tab: 'tools' }, true)}>功能与工具</button>
        </div>
        {!id ? (
          <Empty />
        ) : (
          <Loading resource={detail}>
            {run && (
              <>
                <div className="chat">
                  <div>
                    <small>{run.nickname || run.userId || '本轮消息'}</small>
                    <p>{run.text || run.reason}</p>
                  </div>
                  {run.replies?.map((r, i) => (
                    <div className="mine" key={i}>
                      <small>
                        Pippi · {origins[r.module] || r.module} · {outcome[r.outcome] || '未知'}
                      </small>
                      <p>{r.text || '图片或附件'}</p>
                    </div>
                  ))}
                </div>
                <div className="sect split">
                  <Tabs
                    options={[
                      ['steps', '执行过程'],
                      ['changes', '关系与记忆'],
                    ]}
                    value={tab}
                    set={pick}
                  />
                  <small>{format(run.tokens)} Token</small>
                </div>
                {tab === 'steps' ? (
                  <div className="steps">
                    {run.events
                      ?.filter((e) => e.name !== 'model_stream_progress')
                      .map((e, i) => (
                        <div className="step" key={e.id || i}>
                          <i />
                          {eventTitle(e)}
                          <small>{duration(e.durationMs)}</small>
                        </div>
                      ))}
                    {!run.events?.length && <Empty text="没有留存步骤" />}
                  </div>
                ) : (
                  <div className="memory">
                    {[...(run.social || []), ...(run.changes || []), ...(run.experiences || [])].map(
                      (v, i) => (
                        <p key={i}>{v.reason || v.fact}</p>
                      )
                    )}
                    {!run.social?.length &&
                      !run.changes?.length &&
                      !run.experiences?.length &&
                      '尚无关联记录。'}
                  </div>
                )}
              </>
            )}
          </Loading>
        )}
      </section>
    </div>
  );
}
