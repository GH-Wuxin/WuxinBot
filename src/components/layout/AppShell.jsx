import React, { useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard,
  UsersRound,
  MessagesSquare,
  Disc3,
  UserRound,
  Heart,
  Workflow,
  BookHeart,
  Images,
  Bookmark,
  Network,
  MessageCircleMore,
  FileText,
  SquareTerminal,
  Cpu,
  Boxes,
  Shield,
  Database,
  Settings,
  Search,
  Layers,
  Sun,
  Moon,
  Leaf,
  LogIn,
  PanelLeft,
  PanelLeftOpen,
  ChevronRight,
  MessageCircle,
} from 'lucide-react';
import { visibleMessage } from '../../lib/consoleMessages.js';
import { ReplyProcesses } from '../ReplyProcesses.jsx';
import { Avatar, userAvatarUrl } from '../Avatar.jsx';
import { QQAvatarButton, QQBanner, QQStatus, useQQ } from '../QQAccount.jsx';
import { ConsoleContext, useConsole, Drawer, Tabs, SearchField, Empty } from './controls.jsx';
import { Glide, useControlMotion, changeTheme } from './motion.jsx';
import { index, searches, quickIds, tabs } from './navigation.js';

const nav = [
  [
    '常用',
    [
      ['overview', '总览', LayoutDashboard],
      ['groups', '群聊管理', UsersRound],
      ['logs', '消息记录', MessagesSquare],
      ['osu', 'osu!', Disc3],
      ['members', '成员', UserRound],
    ],
  ],
  [
    'Pippi',
    [
      ['pippi', 'Pippi', Heart],
      ['agent', 'Agent', Workflow],
      ['persona', '人设', BookHeart],
      ['randomImages', '随机发图', Images],
    ],
  ],
  [
    '群友与记忆',
    [
      ['memory', '长期记忆', Bookmark],
      ['relationships', '关系', Network],
      ['social', '接话与好感', MessageCircleMore],
      ['profileLogs', '画像日志', FileText],
    ],
  ],
  [
    '系统',
    [
      ['runtime', '运行控制', SquareTerminal],
      ['model', '模型', Cpu],
      ['integrations', '集成', Boxes],
      ['permissions', '权限', Shield],
      ['maintenance', '维护', Database],
    ],
  ],
];
const entries = [...nav.flatMap((s) => s[1]), ['settings', '偏好设置', Settings]];

const preferences = (id) => 'wuxin.desktop.' + id;
function usePreference(id, fallback) {
  const [value, update] = useState(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(preferences(id)));
      if (id === 'theme') return ['light', 'dark'].includes(stored) ? stored : fallback;
      return typeof stored === 'boolean' ? stored : fallback;
    } catch {
      return fallback;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(preferences(id), JSON.stringify(value));
    } catch {
      /* A locked-down browser can still use this window's preferences. */
    }
  }, [id, value]);
  return [value, update];
}

function Side() {
  const { page, go, setOverlay, theme, setTheme, setCollapsed } = useConsole();
  return (
    <aside>
      <div className="brand">
        <button onClick={() => go('overview')} title="WuxinBot">
          <img src="./icon.png" alt="" />
          <span>WuxinBot</span>
        </button>
        <button
          className="iconbtn fold"
          title="收起导航"
          aria-label="收起导航"
          onClick={() => setCollapsed(true)}
        >
          <PanelLeft size={17} />
        </button>
      </div>
      <button
        className="search"
        aria-label="快速搜索"
        title="快速搜索"
        onClick={() => setOverlay({ type: 'search' })}
      >
        <Search size={16} />
        <span>搜索</span>
        <kbd>Ctrl K</kbd>
      </button>
      <button
        className="directory"
        title="全部功能"
        aria-label="全部功能"
        onClick={() => setOverlay({ type: 'catalog' })}
      >
        <Layers size={16} />
        <span>全部功能</span>
        <small>{entries.length - 1}</small>
      </button>
      <nav className="navscroll" aria-label="页面导航">
        {page !== 'settings' && <Glide selected={page} match="button[aria-current=page]" />}
        {nav.map(([name, items]) => (
          <section key={name}>
            <div className="section-name">{name}</div>
            {items.map(([id, label, I]) => (
              <button
                key={id}
                title={label}
                aria-label={label}
                data-nav={id}
                data-page={id}
                className="navrow"
                aria-current={page === id ? 'page' : undefined}
                onClick={() => go(id)}
              >
                <I size={18} />
                <span>{label}</span>
              </button>
            ))}
          </section>
        ))}
      </nav>
      <div className="sidefoot">
        <button
          className="navrow"
          data-nav="settings"
          aria-current={page === 'settings' ? 'page' : undefined}
          title="偏好设置"
          aria-label="偏好设置"
          onClick={() => go('settings')}
        >
          <Settings size={18} />
          <span>偏好设置</span>
        </button>
        <div className="themes">
          <Glide selected={theme} />
          <button aria-label="浅色" aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>
            <Sun size={15} />
            <span>浅色</span>
          </button>
          <button aria-label="深色" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>
            <Moon size={15} />
            <span>深色</span>
          </button>
        </div>
      </div>
    </aside>
  );
}

function Header() {
  const {
    page,
    full,
    go,
    initial,
    model,
    energy,
    llm,
    paused,
    collapsed,
    setCollapsed,
    saveFlag,
    busy,
    qq,
    db,
    oneBot,
  } = useConsole();
  const online = oneBot?.accountOnline !== false && (oneBot?.connected || oneBot?.transportConnected);
  const savingLabel = energy ? '节能模式：已开启' : '开启节能模式';
  const today = new Date();
  return (
    <header className="top">
      {collapsed && (
        <button className="iconbtn uncollapse" aria-label="展开导航" onClick={() => setCollapsed(false)}>
          <PanelLeftOpen size={19} />
        </button>
      )}
      <h1 key={page}>{entries.find((item) => item[0] === page)?.[1]}</h1>
      {page === 'overview' && (
        <span className="date">
          {today.getMonth() + 1} 月 {today.getDate()} 日
          <span>{today.toLocaleDateString('zh-CN', { weekday: 'long' })}</span>
        </span>
      )}
      {quickIds.includes(page) && (
        <div className="detailSwitch">
          <Tabs
            options={[
              [false, '速览'],
              [true, '完整功能'],
            ]}
            value={full}
            set={(v) => go(page, initial, v)}
            aria="页面视图"
          />
        </div>
      )}
      <div className="controls topbar-right">
        {qq ? (
          <QQStatus />
        ) : (
          <span className="web-model" title={model}>
            {online ? '已连接' : '未连接'} · {model}
          </span>
        )}
        <button
          className="energy"
          disabled={busy}
          aria-label={full && page === 'overview' ? '切换节能模式' : savingLabel}
          aria-pressed={energy}
          title={energy ? '关闭节能模式' : '开启节能模式'}
          onClick={() => saveFlag('tokenSavingMode', !energy)}
        >
          <Leaf size={16} />
          <span>{energy ? '节能中' : '节能'}</span>
        </button>
        <button
          id="llmToggleBtn"
          className="master"
          disabled={busy}
          aria-label="全局 LLM"
          aria-pressed={llm}
          title={llm ? '关闭聊天、生图和后台模型任务' : '开启聊天、生图和后台模型任务'}
          onClick={() => saveFlag('llmEnabled', !llm)}
        >
          LLM {llm ? '开启' : '关闭'}
          <span className="switch" aria-checked={llm} aria-hidden="true">
            <i />
          </span>
        </button>
        <span className="vr" />
        <button
          id="pauseBtn"
          className={'btn pause' + (paused ? ' accent' : '')}
          disabled={busy}
          onClick={() => saveFlag('globalPaused', !paused)}
        >
          {paused ? '恢复' : '暂停'}
        </button>
        {qq ? (
          <QQAvatarButton />
        ) : (
          <button className="web-account" title="集成设置" onClick={() => go('integrations')}>
            <Avatar name="Pippi" src={userAvatarUrl(db.settings.selfQq)} size={30} />
          </button>
        )}
      </div>
    </header>
  );
}

function Catalogue() {
  const { go, setOverlay } = useConsole(),
    [q, type] = useState('');
  const list = entries.filter(
    ([id]) =>
      id !== 'settings' &&
      [...index[id], ...searches.filter((t) => t.page === id).map((t) => t.keys)]
        .join(' ')
        .toLowerCase()
        .includes(q.trim().toLowerCase())
  );
  return (
    <Drawer title="全部功能" wide close={() => setOverlay(null)}>
      <SearchField autoFocus value={q} onChange={type} placeholder="找功能，例如沙盒、群画像、备份" />
      <div className="catalogue">
        {list.map(([id, label, Icon]) => (
          <button key={id} data-open={id} onClick={() => go(id, {}, true)}>
            <Icon size={19} />
            <span>
              <strong>{label}</strong>
              <small>{index[id][1]}</small>
            </span>
            <ChevronRight size={16} />
          </button>
        ))}
      </div>
      {!list.length && <Empty />}
    </Drawer>
  );
}

function SearchPanel() {
  const { go, db, setOverlay, openQQ } = useConsole();
  const [term, type] = useState('');
  const needle = term.trim().toLowerCase();
  const hits = (...parts) => parts.join(' ').toLowerCase().includes(needle);
  const choices = [];
  const append = (label, category, icon, open, keys = '') => {
    if (hits(label, keys)) choices.push({ label, category, icon, open });
  };
  for (const [page, targets] of Object.entries(tabs)) {
    for (const [tab, label] of Object.entries(targets))
      append(label, index[page][0], Layers, () => go(page, { tab }, true));
  }
  for (const [page, name, icon] of entries) {
    const item = searches.find((f) => f.page === page && f.kind === '页面');
    append(
      name,
      '页面',
      icon,
      () => go(page, {}, true),
      [item?.label, item?.keys, index[page]?.[1]].join(' ')
    );
  }
  for (const item of searches.filter((f) => f.kind === '功能'))
    append(item.label, '功能', Layers, () => go(item.page, {}, true), item.keys);
  append('QQ 登录', '账号', LogIn, openQQ, 'NapCat 扫码 掉线');
  append('Token 用量', '总览', LayoutDashboard, () => go('overview'), '7 天 30 天 本月 总用量');
  append('节能模式', '设置', Leaf, () => go('overview'));
  if (needle) {
    for (const group of db.groups || [])
      append(
        group.name || group.groupId,
        '群聊',
        UsersRound,
        () => go('groups', { groupId: group.groupId }, true),
        group.groupId
      );
    for (const member of db.users || [])
      append(
        member.nickname || member.userId,
        '成员',
        UserRound,
        () => go('members', member, true),
        member.userId
      );
    for (const m of [...(db.messages || [])].reverse()) {
      if (!m.requestId || !visibleMessage(m, db.settings)) continue;
      if (hits(m.content, m.nickname))
        append(
          (m.nickname || '消息') + ' · ' + String(m.content || '').slice(0, 60),
          '消息',
          MessageCircle,
          () => go('agent', { requestId: m.requestId }, true),
          needle
        );
    }
  }
  const results = choices.sort((a, b) => Number(b.label === term) - Number(a.label === term)).slice(0, 50);
  return (
    <Drawer title="搜索" compact close={() => setOverlay(null)}>
      <div
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && results[0]) {
            e.preventDefault();
            results[0].open();
          }
        }}
      >
        <SearchField autoFocus value={term} onChange={type} placeholder="搜索功能、群聊、成员和最近消息" />
      </div>
      <div className="searchlist">
        {results.map(({ label, category, icon: Icon, open }, i) => (
          <button key={i} onClick={open}>
            <Icon size={17} />
            <strong>{label}</strong>
            <small>{category}</small>
          </button>
        ))}
        {!results.length && <Empty />}
      </div>
    </Drawer>
  );
}

export function AppShell({
  page,
  initial = {},
  full = false,
  onNavigate,
  db,
  oneBot,
  saveSettings,
  refreshState,
  onPauseToggle,
  onLlmToggle,
  children,
  quick,
  panels,
  warning,
}) {
  const [theme, applyTheme] = usePreference('theme', 'dark');
  const [motion, setMotion] = usePreference('motion', true);
  const [collapsed, setCollapsed] = usePreference('collapsed', false);
  const [overlay, setOverlay] = useState(null);
  const [draft, setDraft] = useState({});
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const timer = useRef(null);
  const main = useRef(null);
  const qq = useQQ();
  const { globalPaused: paused, tokenSavingMode: energy, effectiveModel, model } = db.settings;
  useControlMotion(motion);
  const go = (id, options = {}, detail = false) => {
    setOverlay(null);
    onNavigate(id, options, detail);
  };
  const openQQ = () => {
    setOverlay(null);
    if (qq) qq.show();
    else go('integrations');
  };
  function toast(message) {
    setNotice(message);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setNotice(''), 2600);
  }
  useEffect(() => {
    function keys(e) {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === 'k' &&
        !document.querySelector('dialog[open],.modal-root,.drawer-root')
      ) {
        e.preventDefault();
        setOverlay({ type: 'search' });
      }
    }
    document.addEventListener('keydown', keys);
    return () => {
      document.removeEventListener('keydown', keys);
      clearTimeout(timer.current);
    };
  }, []);
  useEffect(() => {
    const nav = document.querySelector('.navscroll');
    if (nav && page === 'overview') nav.scrollTop = 0;
    else nav?.querySelector('[aria-current=page]')?.scrollIntoView({ block: 'nearest' });
    main.current?.scrollTo(0, 0);
  }, [page, full, initial]);
  async function saveFlag(key, value) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (key === 'globalPaused') await onPauseToggle();
      else if (key === 'llmEnabled') await onLlmToggle();
      else await saveSettings({ [key]: value });
    } catch (err) {
      const label = { globalPaused: '暂停状态', llmEnabled: 'LLM 开关', tokenSavingMode: '节能模式' }[key];
      setError(label + '保存失败，' + err.message);
    } finally {
      setBusy(false);
    }
  }
  const context = {
    page,
    initial,
    full,
    db,
    oneBot,
    go,
    refreshState,
    saveSettings,
    saveFlag,
    busy,
    paused,
    energy,
    llm: db.settings.llmEnabled !== false,
    model: effectiveModel || model || '未设置',
    qq,
    openQQ,
    theme,
    setTheme: (next) => changeTheme(next, theme, applyTheme),
    motion,
    setMotion,
    collapsed,
    setCollapsed,
    overlay,
    setOverlay,
    toast,
    error,
    draft,
    setDraft,
  };
  return (
    <ConsoleContext.Provider value={context}>
      <div className={'app wx-app ' + theme + (collapsed ? ' collapsed' : '')} data-theme={theme}>
        <Side />
        <div className="workspace">
          <Header />
          <main ref={main}>
            <QQBanner />
            {warning}
            {error && !overlay && (
              <div className="warning" role="alert">
                {error}
                <button onClick={() => setError('')}>关闭</button>
              </div>
            )}
            {(page === 'overview' || page === 'agent') && <ReplyProcesses groups={db.groups} />}
            {full ? (
              <div id="view" className="view wx-detail" data-view={page}>
                {children}
              </div>
            ) : (
              quick
            )}
          </main>
        </div>
        {overlay?.type === 'catalog' && <Catalogue />}
        {overlay?.type === 'search' && <SearchPanel />}
        {panels}
        {notice && (
          <div className="toast" role="status">
            {notice}
          </div>
        )}
      </div>
    </ConsoleContext.Provider>
  );
}
