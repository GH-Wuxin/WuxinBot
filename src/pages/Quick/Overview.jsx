import React, { useState, useEffect } from 'react';
import {
  BarChart3,
  ChartSpline,
  MessageCircleMore,
  ChevronRight,
  Send,
  Timer,
  UsersRound,
} from 'lucide-react';
import { api } from '../../lib/api.js';
import { oneBotOnline } from '../../lib/qqStatus.js';
import { usePollingResource } from '../../app/polling.js';
import {
  usagePeriods,
  usageSummary,
  usagePointLabel,
  usageAxis,
  shortNumber,
} from '../Dashboard/usageView.js';
import { Trend } from '../../components/layout/motion.jsx';
import { Block, More, Tabs, duration, format, useConsole } from '../../components/layout/controls.jsx';
import { RoomRows, MessageRows } from './Records.jsx';

// Small, original triangular mesh. Vary the density across the surface so
// controls keep their contrast while the illustration has texture.
const vertices = Array.from({ length: 9 }, (_, j) =>
  Array.from({ length: 33 }, (_, i) => [
    (i - 1) * 41 + (j % 2) * 20 + Math.sin(i * 23 + j * 47) * 9,
    (j - 1) * 37 + Math.sin(i * 17 - j * 29) * 12,
  ])
);
const facets = vertices.slice(1).flatMap((row, y) =>
  row.slice(1).flatMap((point, x) => {
    const a = vertices[y][x],
      b = vertices[y][x + 1],
      c = row[x];
    const triangles =
      (y + x) % 3 === 1
        ? [
            [a, c, point],
            [a, b, point],
          ]
        : [
            [a, b, c],
            [b, c, point],
          ];
    return triangles.map((t, i) => {
      const value = Math.sin(x * 19 + y * 31 + i * 28);
      return (
        <polygon
          key={x + '-' + y + '-' + i}
          fill={value > 0 ? '#ffd3ed' : '#341530'}
          opacity={Math.abs(value) * (0.018 + 0.12 * Math.pow(x / 32, 1.6))}
          points={t.map((p) => p.join(',')).join(' ')}
        />
      );
    });
  })
);
function Facets() {
  return (
    <svg className="facets" viewBox="0 0 1200 190" preserveAspectRatio="none" aria-hidden="true">
      {facets}
      <g stroke="currentColor" fill="none" strokeWidth=".9">
        <path d="M654 195L819 -5M733 195L898 -5M666 195L831 -5M1122 195L1287 -5" />
        <circle cx="1103" cy="42" r="162" />
        <circle cx="1103" cy="42" r="174" />
      </g>
    </svg>
  );
}

// All lines are drawn in the same coordinate system as the buttons.
const track = 'M 79 66 C 139 53 149 111 218 107';
const linkToModel = 'M 218 107 C 281 107 321 65 387 65';
const nodes = [
  { x: 79, y: 66 },
  { x: 218, y: 107 },
  { x: 387, y: 65 },
];

function ServiceTrack({ online, link, label }) {
  const { llm, setOverlay, openQQ } = useConsole();
  const links = [
    { name: 'QQ', status: label, action: '账号管理', state: online ? 'live' : 'warn', target: 'qq' },
    {
      name: 'OneBot',
      status: !online ? '等待登录' : link ? '已连接' : '连接中断',
      action: '查看连接',
      state: !online ? 'sleep' : link ? 'live' : 'warn',
      target: 'connection',
    },
    {
      name: 'LLM',
      status: llm ? '已开启' : '已关闭',
      action: '模型设置',
      state: llm ? 'live' : 'sleep',
      target: 'llm',
    },
  ];
  return (
    <div className="track" role="group" aria-label="消息连接与模型">
      <div className="track-inner">
        <svg className="ribbon" viewBox="0 0 462 190" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="tail" x1="0" x2="1" y1="0" y2="1">
              <stop stopColor="#ff66ab" stopOpacity=".62" />
              <stop offset="1" stopColor="#a076ec" stopOpacity=".5" />
            </linearGradient>
          </defs>
          <g opacity={online && link ? 1 : 0.34} strokeLinecap="round" fill="none">
            <path d={track} stroke="var(--track-outline)" strokeWidth="49" />
            <path d={track} stroke="var(--track-under)" strokeWidth="45" />
            <path d={track} stroke="url(#tail)" strokeWidth="44" />
            <path
              d={track}
              stroke="var(--track-outline)"
              strokeDasharray="1 13"
              strokeWidth="3.3"
              opacity=".86"
            />
          </g>
          <g fill="none" strokeLinecap="round" opacity={online && link && llm ? 1 : 0.3}>
            <path d={linkToModel} stroke="var(--follow)" strokeWidth="5.5" strokeDasharray=".1 14" />
          </g>
        </svg>
        {links.map(({ name, status, action, state, target }, i) => (
          <button
            key={target}
            className={'node n' + (i + 1) + ' ' + (state === 'live' ? 'ready' : state)}
            data-node={target}
            aria-label={name + ' · ' + status + ' · ' + action}
            title={action}
            style={{ left: (nodes[i].x / 462) * 100 + '%', top: (nodes[i].y / 190) * 100 + '%' }}
            onClick={() => (target === 'qq' ? openQQ() : setOverlay({ type: target }))}
          >
            <span className="disc">
              <span>{state === 'live' ? i + 1 : state === 'sleep' ? '–' : '!'}</span>
            </span>
            <span className="node-label">
              <b>{name}</b>
              <span>{status}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Hero() {
  const { paused, llm, db, go, model, qq, oneBot } = useConsole();
  const health = usePollingResource(() => api('/api/health'), 10000);
  const transport = qq?.transport || health.data?.onebot || oneBot;
  const online =
    qq?.account?.phase === 'loggedIn' ||
    (qq?.account?.phase !== 'login' && transport?.accountOnline === true);
  const link = transport?.transportConnected !== undefined ? oneBotOnline(transport) : !!transport?.connected;
  const label = online
    ? '在线'
    : qq?.status.phase === 'login'
      ? '待登录'
      : transport?.accountOnline === false
        ? '离线'
        : '检查中';
  const rooms = db.groups || [],
    n = rooms.filter((r) => r.enabled).length;
  const latency = health.error ? null : health.data?.llm?.avgLatencyMs;
  const info = [
    ['今日消息', format(db.stateStats?.todayMessages), '', MessageCircleMore, 'logs'],
    ['今日请求', format(db.usageStats?.today?.requests), '', Send, 'agent'],
    ['模型平均延迟', duration(latency), '', Timer, 'model'],
    ['启用群聊', String(n), '/ ' + rooms.length, UsersRound, 'groups'],
  ];
  const status = paused
    ? '已暂停'
    : !online
      ? 'QQ ' + label
      : !link
        ? '连接中断'
        : llm
          ? '运行中'
          : 'LLM 已关闭';
  return (
    <section className="hero">
      <Facets />
      <div className="heroInfo">
        <div className="profile">
          <button aria-label="查看 Pippi 此刻" onClick={() => go('pippi')}>
            Pippi<span>!</span>
          </button>
          <span className={'live ' + (!online || !link || paused ? 'stopped' : '')}>
            <i />
            {status}
          </span>
          <button className="model" onClick={() => go('model')}>
            {model}
            <ChevronRight size={14} />
          </button>
        </div>
        <div className="stats">
          {info.map(([name, value, unit, I, to]) => (
            <button key={name} onClick={() => go(to)}>
              <span>
                <I size={15} />
                {name}
              </span>
              <b>
                {value}
                {unit && <small>{unit}</small>}
              </b>
            </button>
          ))}
        </div>
      </div>
      <ServiceTrack online={online} link={link} label={label} />
    </section>
  );
}

function Graph({ summary, period }) {
  const [index, set] = useState(null);
  const rows = summary.points;
  const [chart, style] = useState('line');
  useEffect(() => set(null), [period]);
  if (!rows.length && (period !== 'all' || !summary.totals.totalTokens))
    return <div className="empty">所选时段暂无已记录用量</div>;
  if (!rows.length) {
    const data = summary.totals;
    const input = Math.min(100, (Number(data.promptTokens || 0) / data.totalTokens) * 100);
    return (
      <div className="lifetime">
        <div className="split">
          <span>累计输入 {input.toFixed(1)}%</span>
          <span>累计输出 {(100 - input).toFixed(1)}%</span>
        </div>
        <div>
          <i style={{ width: input + '%' }} />
        </div>
        <small>包含已超出分时记录保留期的用量。</small>
      </div>
    );
  }
  const active = rows[index];
  const w = 700,
    h = 144;
  const maximum = Math.max(...rows.map((r) => Number(r.totalTokens) || 0));
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(1, maximum / 4))));
  const step = Math.max(1, Math.ceil(maximum / (4 * unit)) * unit);
  const yMax = step * 4;
  const x = (i) => (rows.length === 1 ? w / 2 : (i * w) / (rows.length - 1)),
    y = (i) => h - (h * Number(rows[i].totalTokens || 0)) / yMax;
  const points = rows.map((r, i) => [x(i), y(i)]);
  const ticks = usageAxis(rows);
  const activeX = active ? x(index) : 0;
  return (
    <div className="graph">
      <div className="chartSurface" onPointerLeave={() => set(null)}>
        {[4, 3, 2, 1, 0].map((n) => (
          <div key={n} className="gridline" style={{ top: 100 - 25 * n + '%' }}>
            <span>{n * step >= 10000 ? (n * step) / 10000 + '万' : n * step}</span>
          </div>
        ))}
        <svg viewBox={'0 0 ' + w + ' ' + h} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id="fill" x1="0%" y1="0%" x2="0%" y2="100%">
              <stop offset="0%" stopColor="var(--chart)" stopOpacity=".29" />
              <stop offset="100%" stopColor="var(--chart)" stopOpacity=".015" />
            </linearGradient>
          </defs>
          {chart === 'line' ? (
            <Trend points={points} w={w} h={h} />
          ) : (
            points.map(([a, b], i) => {
              const bw = Math.min(34, (w / rows.length) * 0.66);
              return (
                <rect
                  key={period + i}
                  style={{ '--order': i / rows.length }}
                  x={a - bw / 2}
                  y={b}
                  rx="3"
                  width={bw}
                  height={h - b}
                  fill="var(--chart)"
                  opacity={active && index !== i ? 0.4 : 0.86}
                />
              );
            })
          )}
          {active && (
            <line
              x1={activeX}
              x2={activeX}
              y1="0"
              y2={h}
              stroke="var(--chart)"
              strokeDasharray="4 4"
              opacity=".7"
            />
          )}
        </svg>
        {ticks.map((t) => (
          <span className="tick" key={t.index} style={{ left: (x(t.index) / w) * 100 + '%' }}>
            {t.label}
          </span>
        ))}
        {rows.map((r, i) => (
          <button
            className="hit"
            data-point={i}
            aria-label={
              usagePointLabel(r, period, summary.timeZone) + '，' + format(r.totalTokens) + ' Token'
            }
            key={i}
            style={{ left: (x(i) / w) * 100 + '%', width: 100 / Math.max(1, rows.length - 1) + '%' }}
            onFocus={() => set(i)}
            onBlur={() => set(null)}
            onPointerEnter={() => set(i)}
            onClick={() => set(i)}
          />
        ))}
        {(active || chart === 'line') && (
          <i
            className="point"
            style={{
              left: (x(active ? index : rows.length - 1) / w) * 100 + '%',
              top: (y(active ? index : rows.length - 1) / h) * 100 + '%',
            }}
          />
        )}
        {active && (
          <div
            role="tooltip"
            className="tip"
            style={{
              left: 'clamp(75px,' + (activeX / w) * 100 + '%,calc(100% - 75px))',
              top: (y(index) / h) * 100 + '%',
            }}
          >
            <span>{usagePointLabel(active, period, summary.timeZone)}</span>
            <strong>{format(active.totalTokens)} Token</strong>
            <span>{active.requests} 次请求</span>
          </div>
        )}
      </div>
      <button
        className="graphSwitch"
        title={chart === 'line' ? '切换柱状图' : '切换折线图'}
        aria-label={chart === 'line' ? '切换柱状图' : '切换折线图'}
        onClick={() => style(chart === 'line' ? 'bar' : 'line')}
      >
        {chart === 'line' ? <BarChart3 size={16} /> : <ChartSpline size={16} />}
      </button>
    </div>
  );
}
function Usage() {
  const { db } = useConsole();
  const [period, setPeriod] = useState('hourly24');
  const sum = usageSummary(db.usageStats, db.usage, period),
    total = shortNumber(sum.totals.totalTokens);
  return (
    <Block
      title="Token 用量"
      extra="usage"
      actions={
        <Tabs
          options={usagePeriods.map((p) => [p.value, p.label])}
          value={period}
          set={setPeriod}
          aria="用量范围"
        />
      }
    >
      <div key={period} className="quantity">
        <strong title={format(sum.totals.totalTokens)}>
          {total.value}
          <small>{total.unit}</small>
        </strong>
        <span>{format(sum.totals.requests)} 次请求</span>
      </div>
      <Graph summary={sum} period={period} />
      <div className="usagefoot">
        {[
          ['输入', sum.totals.promptTokens],
          ['输出', sum.totals.completionTokens],
          ['缓存命中', sum.cached],
          ['命中率', sum.cacheRate == null ? '—' : sum.cacheRate.toFixed(1) + '%'],
        ].map(([k, v]) => (
          <div key={k}>
            <small>{k}</small>
            <b>{typeof v === 'string' ? v : format(v)}</b>
          </div>
        ))}
      </div>
    </Block>
  );
}

export function Overview() {
  const { db, go, energy } = useConsole();
  return (
    <div className="stack">
      <Hero />
      {energy && (
        <div className="warning">
          节能中，画像仍会更新。聊天使用精简提示词，工具查询、自主阅读和自动图片记忆暂停。
          <button onClick={() => go('overview', {}, true)}>查看详情</button>
        </div>
      )}
      <section className="dashboard">
        <Usage />
        <Block title="群聊" extra="groups" actions={<More onClick={() => go('groups')}>全部群聊</More>}>
          <RoomRows list={(db.groups || []).slice(0, 5)} summary />
        </Block>
      </section>
      <Block title="最近回复" extra="history" actions={<More onClick={() => go('logs')} />}>
        <MessageRows limit={5} />
      </Block>
    </div>
  );
}
