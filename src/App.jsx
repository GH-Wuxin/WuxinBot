import React, { useEffect, useRef, useState } from 'react';
import './styles/tokens.css';
import './styles/globals.css';
import './styles/components.css';
import './styles/osu-console.css';
import './styles/runtime.css';
import './styles/prototype.css';
import './styles/overrides.css';
import './pages/Dashboard/usage.css';
import './styles/qq-account.css';
import { QuickPage, QuickPanels } from './pages/Quick/index.jsx';
import { quickIds } from './components/layout/navigation.js';
import './styles/rhythm/shell.css';
import './styles/rhythm/details.css';
import { createConsoleStateReader } from './app/consoleState.js';
import { AppShell } from './components/layout/AppShell.jsx';
import { QQAccountProvider } from './components/QQAccount.jsx';
import { DashboardPage } from './pages/Dashboard/index.jsx';
import { GroupsPage } from './pages/Groups/index.jsx';
import { RandomImagesPage } from './pages/RandomImages/index.jsx';
import { AgentPage } from './pages/Agent/index.jsx';
import { OsuPage } from './pages/Osu/index.jsx';
import { MembersPage } from './pages/Members/index.jsx';
import { PersonaPage } from './pages/Persona/index.jsx';
import { MemoryPage } from './pages/Memory/index.jsx';
import { RelationshipsPage } from './pages/Relationships/index.jsx';
import { SocialPage } from './pages/Social/index.jsx';
import { PippiPage } from './pages/Pippi/index.jsx';
import { ProfileLogsPage } from './pages/ProfileLogs/index.jsx';
import { ModelsPage } from './pages/Models/index.jsx';
import { IntegrationsPage } from './pages/Integrations/index.jsx';
import { PermissionsPage } from './pages/Permissions/index.jsx';
import { LogsPage } from './pages/Logs/index.jsx';
import { MaintenancePage } from './pages/Maintenance/index.jsx';
import { RuntimePage } from './pages/Runtime/index.jsx';
import { api, rememberAdminPassword, resetAdminAuthPrompt } from './lib/api.js';

export function App() {
  return <QQAccountProvider><Console /></QQAccountProvider>;
}

function Console() {
  const [tab, setTab] = useState('overview');
  const [selection, setSelection] = useState({});
  const [detailed, setDetailed] = useState(false);
  const [visit, newVisit] = useState(0);
  const navigate = (page, next = {}, full = true) => {
    setSelection(next);
    setTab(page);
    setDetailed(full);
    newVisit(n => n + 1);
  };
  const full = detailed || (!quickIds.includes(tab) && tab !== 'settings');
  const [state, setState] = useState(null);

  const [loadError, setLoadError] = useState('');
  const desktop = Boolean(typeof window !== 'undefined' && window.desktop?.isDesktop);
  const writes = useRef(Promise.resolve());
  const [reader] = useState(() => createConsoleStateReader(
    api,
    snapshot => setState(current => ({ ...current, ...snapshot })),
    setLoadError
  ));
  const refresh = reader.refresh;

  useEffect(() => {
    let stopped = false;
    let timer = null;
    const schedule = () => {
      if (timer) window.clearTimeout(timer);
      if (!stopped && document.visibilityState !== 'hidden') timer = window.setTimeout(run, 10000);
    };
    const run = async () => {
      await reader.poll();
      schedule();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        if (timer) window.clearTimeout(timer);
        timer = null;
      } else {
        void run();
      }
    };
    void run();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      reader.cancel();
    };
  }, [reader]);

  const saveSettings = (patch) => {
    // Independent controls may be clicked in quick succession. Apply their
    // full snapshots in write order, and allow a retry after a failed write.
    const save = writes.current.then(async () => {
      const data = await api('/api/settings', { method: 'POST', body: patch, timeoutMs: 15000 });
      rememberAdminPassword(patch.adminPassword);
      await refresh(data);
    });
    writes.current = save.catch(() => {});
    return save;
  };

  if (!state && desktop) return <RuntimePage standalone onServerReady={reader.poll} loadError={loadError} />;
  if (!state) {
    return <div className="boot"><p>{loadError || '正在打开控制台...'}</p>{loadError && <button onClick={() => { resetAdminAuthPrompt(); refresh(); }}>重试</button>}</div>;
  }

  const db = state.db;
  return <AppShell
    key={db.settings.selfQq}
    page={tab}
    initial={selection}
    full={full}
    quick={<QuickPage key={tab} />}
    panels={<QuickPanels />}
    warning={loadError && <div className="warning" role="alert">连接刷新失败，正在显示上一次数据：{loadError}<button onClick={refresh}>重试</button></div>}
    saveSettings={saveSettings}
    refreshState={refresh}
    onNavigate={navigate}
    db={db}
    oneBot={state.oneBot}
    onPauseToggle={() => saveSettings({ globalPaused: !db.settings.globalPaused })}
    onLlmToggle={() => saveSettings({ llmEnabled: db.settings.llmEnabled === false })}
  >
    <React.Fragment key={visit}>
      {tab === 'overview' && <DashboardPage db={db} oneBot={state.oneBot} saveSettings={saveSettings} refreshState={refresh} onNavigate={navigate} />}
      {tab === 'groups' && <GroupsPage initial={selection} db={db} refreshState={refresh} saveSettings={saveSettings} />}
      {tab === 'randomImages' && <RandomImagesPage db={db} refreshState={refresh} saveSettings={saveSettings} />}
      {tab === 'agent' && <AgentPage key={db.settings.selfQq} db={db} initial={selection} onNavigate={navigate} saveSettings={saveSettings} />}
      {tab === 'osu' && <OsuPage initial={selection} db={db} refreshState={refresh} />}
      {tab === 'members' && <MembersPage initial={selection} db={db} refreshState={refresh} />}
      {tab === 'persona' && <PersonaPage db={db} saveSettings={saveSettings} onNavigate={navigate} />}
      {tab === 'memory' && <MemoryPage db={db} initial={selection} saveSettings={saveSettings} refreshState={refresh} />}
      {tab === 'relationships' && <RelationshipsPage db={db} refreshState={refresh} />}
      {tab === 'pippi' && <PippiPage key={db.settings.selfQq} db={db} initial={selection} onNavigate={navigate} />}
      {tab === 'social' && <SocialPage db={db} initial={selection} refreshState={refresh} saveSettings={saveSettings} />}
      {tab === 'profileLogs' && <ProfileLogsPage />}
      {tab === 'model' && <ModelsPage db={db} saveSettings={saveSettings} />}
      {tab === 'integrations' && <IntegrationsPage db={db} oneBot={state.oneBot} saveSettings={saveSettings} refreshState={refresh} />}
      {tab === 'permissions' && <PermissionsPage db={db} saveSettings={saveSettings} refreshState={refresh} />}
      {tab === 'logs' && <LogsPage db={db} />}
      {tab === 'maintenance' && <MaintenancePage />}
      {tab === 'runtime' && <RuntimePage onServerReady={refresh} />}
    </React.Fragment>
  </AppShell>;
}
