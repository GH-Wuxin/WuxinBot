import React, { useState } from 'react';
import { usePollingResource } from '../../app/polling.js';
import { visibleMessage } from '../../lib/consoleMessages.js';
import { groupSettings } from '../../lib/groupSettings.js';
import { api } from '../../lib/api.js';
import { Avatar, groupAvatarUrl, userAvatarUrl } from '../../components/Avatar.jsx';
import { useQQOnline } from '../../components/QQAccount.jsx';
import { RefreshButton } from '../../components/ui/RefreshButton.jsx';
import { usagePeriods, periodLabels, usageSummary, shortNumber, usageTime, usagePointLabel, usageAxis } from './usageView.js';
import { usesOfficialOpenAI, estimateOpenAIModelsCost, formatUsd } from './openaiPricing.js';

// 结构与 class 名对齐原型 PAGES.overview，数据换成本地真实字段。
const num = (value) => Number(value || 0).toLocaleString('en-US');
const wan = (value) => (Number(value || 0) / 10000).toFixed(1);
const modeLabel = (mode) => ({ mention: '@ 回复', natural: '自然群友', light: '轻度参与', osu: '仅 osu! 指令' }[mode] || mode || '未设置');
const timeOf = (iso) => {
  const date = new Date(iso || '');
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
};



export function DashboardPage({ db, oneBot, saveSettings, refreshState, onNavigate }) {
  const [period, setPeriod] = useState('hourly24');
  const [hovered, setHovered] = useState(null);
  const [savingEnergy, setSavingEnergy] = useState(false), [actionError, setActionError] = useState('');
  const toggleEnergy = async () => {
    setSavingEnergy(true); setActionError('');
    try { await saveSettings({ tokenSavingMode: db.settings.tokenSavingMode !== true }); }
    catch (error) { setActionError(error.message); }
    finally { setSavingEnergy(false); }
  };
  const health = usePollingResource(() => api('/api/health'), 5000);
  const settings = db.settings || {};
  const paused = Boolean(settings.globalPaused);
  const model = settings.effectiveModel || settings.model || '未设置';
  const online = useQQOnline(oneBot);

  const groups = db.groups || [];
  const enabledGroups = groups.filter((group) => group.enabled).length;
  const experienceCount = Object.keys(db.experience || {}).length;
  const today = db.usageStats?.today || {};
  const selected = usageSummary(db.usageStats, db.usage, period);
  const openAIPricing = usesOfficialOpenAI(settings);
  const openAIUsage = db.usageStats?.openai?.[period];
  const openAICost = openAIPricing && openAIUsage ? estimateOpenAIModelsCost(openAIUsage.models) : null;
  const openAICostValue = openAICost?.cost ?? null;
  const openAIUnpricedModels = openAICost?.unpricedModels || [];
  const openAICostPartial = openAIUsage?.partial === true || openAIUnpricedModels.length > 0;
  const rows = selected.points;
  const points = rows.map((point) => Number(point.totalTokens || 0));
  const maximum = Math.max(1, ...points);
  const total = Number(selected.totals.totalTokens || 0);
  const displayTotal = shortNumber(total);
  const axis = usageAxis(rows);
  const rangeStart = selected.coverage?.start ?? rows[0]?.start;
  const rangeEnd = selected.coverage?.end ?? rows.at(-1)?.end ?? rows.at(-1)?.start;
  const rangeLabel = period === 'all' ? '全部累计' : [usageTime(rangeStart, selected.timeZone), usageTime(rangeEnd, selected.timeZone)].filter(Boolean).join(' – ');
  const cacheRate = today.cacheMeasuredPromptTokens
    ? (Number(today.cachedTokens || 0) / Number(today.cacheMeasuredPromptTokens)) * 100
    : null;
  const latencyMs = health.error ? null : health.data?.llm?.avgLatencyMs;
  const failures = health.error ? null : health.data?.llm?.recentFailures;
  const daily7 = db.usageStats?.daily7 || [];
  const yesterday = daily7.length > 1 ? daily7[daily7.length - 2] : null;
  const yesterdayTokens = Number(yesterday?.totalTokens || 0);
  const todayTokens = Number(today.totalTokens || 0);
  const tokenDelta = yesterdayTokens > 0 ? ((todayTokens - yesterdayTokens) / yesterdayTokens) * 100 : null;
  const replies = (db.messages || []).filter((message) => message.role === 'assistant' && visibleMessage(message,settings)).slice(-4).reverse();
  const statusText = health.error ? '状态刷新失败' : paused ? '已暂停' : online ? '运行中' : '未连接';

  return <>
    <div className="page-head">
      <div><h1>总览</h1><p>这台机器人现在在做什么，今天花了多少。</p></div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" className={'btn' + (settings.tokenSavingMode ? ' btn-primary' : '')} aria-pressed={settings.tokenSavingMode === true} disabled={savingEnergy} onClick={toggleEnergy}>{savingEnergy ? '保存中…' : settings.tokenSavingMode ? '节能模式：已开启' : '开启节能模式'}</button>
        <RefreshButton className="btn btn-ghost" label="刷新状态" onClick={() => Promise.all([refreshState(), health.refresh()])} />
        <button type="button" className="btn" onClick={() => onNavigate('runtime')}>更多操作</button>
      </div>
    </div>

    {actionError && <div className="note" role="alert" style={{ color: 'var(--red)' }}>{actionError}</div>}
    {settings.tokenSavingMode && <div className="note" style={{ marginBottom: 12 }}>节能中：画像仍会更新，首次至少 50 条可用记录，后续至少 240 条新记录且间隔 12 小时；明确 @ 或私聊直接回复，名字提及仍由简短门控判断，暂不调整好感与心情。聊天使用精简提示词，仅保留表情包选择与发送；自主阅读和自动图片记忆暂停。</div>}
    <div className="hero">
      <div>
        <span className="hero-eyebrow">WuxinBot · {paused ? '已暂停' : online ? '在线' : '未连接'}</span>
        <h2>今天已经回了 <em>{num(today.requests)}</em> 次请求</h2>
        <p>{enabledGroups} 个群在跑 · 平均延迟 {latencyMs ? (latencyMs / 1000).toFixed(1) + ' 秒' : '—'} · 缓存命中 {cacheRate == null ? '—' : cacheRate.toFixed(1) + '%'}</p>
      </div>
      <div className="hero-side">
        <div><span>今日 Token</span><b>{wan(today.totalTokens)} 万</b></div>
        <div><span>经验成员</span><b>{num(experienceCount)}</b></div>
        <div><span>模型</span><b>{String(model).replace(/^deepseek-/, '')}</b></div>
      </div>
    </div>

    <div className="grid grid-4" style={{ marginBottom: 16 }}>
      <div className="card stat"><div className="stat-label">机器人</div><div className="stat-value">{statusText}</div><div className="stat-note">OneBot {online ? '已连接' : '未连接'} · {enabledGroups} 个群启用</div></div>
      <div className="card stat"><div className="stat-label">今日消息</div><div className="stat-value">{num(db.stateStats?.todayMessages)}</div><div className="stat-note">00:00 至今</div></div>
      <div className="card stat"><div className="stat-label">今日 Token</div><div className="stat-value">{wan(todayTokens)}<span className="stat-unit">万</span></div><div className="stat-note">昨日 {wan(yesterdayTokens)} 万{tokenDelta == null ? '' : ' · ' + (tokenDelta >= 0 ? '+' : '') + tokenDelta.toFixed(0) + '%'}</div></div>
      <div className="card stat"><div className="stat-label">经验成员</div><div className="stat-value">{num(experienceCount)}</div><div className="stat-note">累计 {num(db.usage?.replies)} 次回复</div></div>
    </div>

    <div className="grid grid-main" style={{ marginBottom: 16 }}>
      <div className="card usage-card" data-period={period}>
        <div className="card-head usage-card-head">
          <span className="card-title">Token 用量</span>
          <div className="usage-periods" role="group" aria-label="Token 用量时间范围">
            {usagePeriods.map(option => <button type="button" key={option.value} aria-pressed={period === option.value}
              onClick={() => { setPeriod(option.value); setHovered(null); }}>{option.label}</button>)}
          </div>
        </div>
        <div className="usage-value-row">
          <div className="usage-total" data-value={total} title={num(total) + ' Token'}>{displayTotal.value}<span>{displayTotal.unit}</span></div>
          <span className="usage-requests">{num(selected.totals.requests)} 次请求</span>
        </div>
        <div className="usage-range">{rangeLabel || periodLabels[period]}{period !== 'all' && ' · 北京时间'}</div>
        {period !== 'all' ? <>
          <div className={'usage-chart' + (hovered != null ? ' is-hovering' : '')} aria-label={periodLabels[period] + ' Token 用量图'}
            onPointerLeave={() => setHovered(null)}>
            {rows.map((point, index) => {
              const tokens = points[index], active = hovered === index;
              const label = usagePointLabel(point, period, selected.timeZone);
              return <div className={'usage-bar-slot' + (active ? ' is-active' : '')} key={point.start ?? index}
                style={{'--bar-height': Math.max(2, tokens / maximum * 100) + '%'}}>
                <button type="button" className={'usage-bar' + (!tokens ? ' is-zero' : '') + (point.partial ? ' is-partial' : '')}
                  data-start={point.start} data-label={point.label} data-tokens={tokens}
                  aria-label={`${label}，${num(tokens)} Token${point.partial ? '，记录不完整' : ''}`}
                  onPointerEnter={() => setHovered(index)} onFocus={() => setHovered(index)} onBlur={() => setHovered(null)} />
                {active && <div role="tooltip" className={'usage-tooltip' + (index < rows.length / 4 ? ' at-start' : index > rows.length * 3 / 4 ? ' at-end' : '')}>
                  <b>{num(tokens)} Token</b><span>{label}</span>
                  <small>{num(point.requests)} 次请求 · 占 {total > 0 ? (tokens / total * 100).toFixed(1) : '0.0'}%{point.partial ? ' · 记录不完整' : ''}</small>
                </div>}
              </div>;
            })}
            {!points.some(Boolean) && <span className="usage-empty">所选时段暂无已记录用量</span>}
          </div>
          <div className="usage-axis" style={{gridTemplateColumns: `repeat(${Math.max(1, rows.length)}, minmax(0, 1fr))`}}>
            {axis.map(tick => <span key={tick.index} data-start={tick.start} style={{gridColumn: tick.index + 1}}>{tick.label}</span>)}
          </div>
        </> : <div className="usage-lifetime-note">累计数包含全部已保存用量，也包含分时明细过期前的记录。</div>}
        {selected.coverage?.partial && <p className="usage-note">分时记录保留自 {usageTime(selected.coverage.availableSince, selected.timeZone)}；较早部分缺失，本范围显示已记录用量。累计总量仍保留。</p>}
        <div className="legend usage-legend">
          <div><span>输入</span><strong data-usage="input">{num(selected.totals.promptTokens)}</strong></div>
          <div><span>输出</span><strong data-usage="output">{num(selected.totals.completionTokens)}</strong></div>
          <div><span>缓存命中</span><strong data-usage="cached">{num(selected.cached)}</strong></div>
          <div><span>命中率</span><strong data-usage="cache-rate" className="mint">{selected.cacheRate == null ? '—' : selected.cacheRate.toFixed(1) + '%'}</strong></div>
        </div>
      </div>
      <div className="stack">
        <div className="card">
          <div className="card-head"><span className="card-title">运行状态</span><a className="card-more" href="#" onClick={(event) => { event.preventDefault(); onNavigate('logs'); }}>详情 →</a></div>
          <div className="kv"><span>QQ / OneBot</span><b className={online ? 'mint' : undefined}>{health.error ? '未知' : online ? '已连接' : '未连接'}</b></div>
          <div className="kv"><span>模型平均延迟</span><b>{latencyMs ? (latencyMs / 1000).toFixed(1) + ' 秒' : '暂无'}</b></div>
          <div className="kv"><span>近期模型错误</span><b>{failures ? String(failures) : '无'}</b></div>
          <div className="kv"><span>当前模型</span><b>{model}</b></div>
        </div>
        <div className="card">
          <div className="card-head"><span className="card-title">模型通道</span><a className="card-more" href="#" onClick={(event) => { event.preventDefault(); onNavigate('model'); }}>管理 →</a></div>
          {openAIPricing ? <div className="kv">
            <span>{period === 'all' ? 'OpenAI 累计估算成本' : periodLabels[period] + ' OpenAI 估算成本'}{openAICostPartial ? '（部分）' : ''}</span>
            <b data-openai-cost title={openAICostPartial && openAIUsage?.availableSince ? '用量记录自 ' + usageTime(openAIUsage.availableSince, db.usageStats?.openai?.timeZone) : undefined}>{formatUsd(openAICostValue)}</b>
          </div> : null}
          {openAIPricing && openAIUnpricedModels.length > 0 ? <div className="note" data-openai-unpriced>尚未计价：{openAIUnpricedModels.join('、')}。以上金额仅包含已配置价格的模型。</div> : null}
          {openAIPricing ? <div className="note">按本地标准价格表估算，不等同于官方账单。</div> : null}
          <div className="kv"><span>接口供应商</span><b>{settings.llmProvider === 'codex-app-server' ? 'Codex 配额' : 'OpenAI 兼容'}</b></div>
          <div className="kv"><span>今日请求</span><b>{num(today.requests)}</b></div>
        </div>
      </div>
    </div>

    <div className="grid grid-2">
      <div className="card">
        <div className="card-head"><span className="card-title">群聊</span><a className="card-more" href="#" onClick={(event) => { event.preventDefault(); onNavigate('groups'); }}>全部 →</a></div>
        <div className="rows">
          {groups.slice(0, 5).map((group) => <div className="row" key={group.groupId}>
            <Avatar name={group.name} src={groupAvatarUrl(group.groupId, group.avatarUrl || group.avatar_url)} size={28} />
            <div className="row-main">
              <div className="row-title">{group.name || group.groupId}</div>
              <div className="row-sub">{group.groupId} · {modeLabel(group.mode)}</div>
            </div>
            <span className={'chip' + (group.enabled ? ' chip--mint' : '')}>{group.enabled ? '启用' : '停用'}</span>
            <button type="button" className={'switch' + (group.enabled ? ' is-on' : '')} aria-label={(group.name || group.groupId) + ' 启用状态'} onClick={() => api('/api/groups', { method: 'POST', body: groupSettings(group, { enabled: !group.enabled }) }).then(refreshState).catch(error => setActionError(error.message))} />
          </div>)}
          {!groups.length && <div className="note">还没有配置群聊。</div>}
        </div>
      </div>
      <div className="card">
        <div className="card-head"><span className="card-title">最近回复</span><a className="card-more" href="#" onClick={(event) => { event.preventDefault(); onNavigate('logs'); }}>日志 →</a></div>
        <div className="rows">
          {replies.map((message) => <div className="row" key={message.id}>
            <Avatar
              name={message.replyToNickname || message.nickname}
              src={userAvatarUrl(message.replyToUserId || message.userId)}
              size={28}
            />
            <div className="row-main">
              <div className="row-title">{message.replyToNickname || message.nickname || '机器人'}</div>
              <div className="row-sub">{String(message.content || '').slice(0, 40)}</div>
            </div>
            <span className="row-value" style={{ color: 'var(--muted)', fontWeight: 500 }}>{timeOf(message.createdAt)}</span>
          </div>)}
          {!replies.length && <div className="note">最近还没有回复记录。</div>}
        </div>
      </div>
    </div>
  </>;
}
