import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ExternalLink, RefreshCw, X, QrCode } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { api } from '../lib/api.js';
import { qqStatus, oneBotOnline } from '../lib/qqStatus.js';
import { Avatar, userAvatarUrl } from './Avatar.jsx';
import '../styles/qq-account.css';

const QQContext = createContext(null);
export const useQQ = () => useContext(QQContext);

function accountProfile(account) {
  const number = account?.actual || account?.expected || '';
  const name = account?.nick || 'Pippi';
  // Reuse the existing QQ image source. Refresh an unchanged account's
  // portrait periodically without downloading it on every status poll.
  const url = userAvatarUrl(number);
  const src = url ? url + '&v=' + Math.floor(Date.now() / 900000) : '';
  return { number, name, src };
}

export function useQQOnline(oneBot) {
  const qq = useQQ();
  if (!qq) return oneBot?.accountOnline !== false && Boolean(oneBot?.connected || oneBot?.transportConnected);
  if (['unverified', 'config'].includes(qq.status.phase)) return oneBotOnline(qq.transport);
  return qq.status.online;
}

export function QQAccountProvider({ children }) {
  const bridge = typeof window !== 'undefined' ? window.desktop?.qq : null;
  const [open, setOpen] = useState(false);
  const [scan, setScan] = useState(false);
  const [account, setAccount] = useState(null);
  const [transport, setTransport] = useState(null);
  const [revision, setRevision] = useState(0);
  const [delayed, setDelayed] = useState(false);
  const recovering = useRef(false);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => {
    recovering.current = false;
    setOpen(false);
    setScan(false);
    setAccount(current => current && { ...current, qr: undefined });
  }, []);
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => bridge?.onOpen(show), [bridge, show]);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    let timer;
    let pending = false;
    async function poll() {
      clearTimeout(timer);
      if (!active || pending || document.hidden) return;
      pending = true;
      const [next, health] = await Promise.all([
        bridge.status(open && scan).catch(() => ({ phase: 'unreachable' })),
        api('/api/health', { timeoutMs: 2800 }, false).catch(() => null),
      ]);
      pending = false;
      if (!active) return;
      setAccount(next.phase ? next : { ...next, phase: 'unreachable' });
      setTransport(health?.onebot || null);
      timer = setTimeout(poll, open ? 1800 : 10000);
    }
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [bridge, open, scan, revision]);

  const waiting = qqStatus(account, transport).phase === 'connecting';
  useEffect(() => {
    setDelayed(false);
    if (!waiting) return;
    const timer = setTimeout(() => setDelayed(true), 35000);
    return () => clearTimeout(timer);
  }, [waiting]);
  const status = qqStatus(account, transport, delayed);
  useEffect(() => {
    if (!open) return;
    if (['login', 'offline', 'stopped'].includes(status.phase)) recovering.current = true;
    if (status.phase !== 'login') setScan(false);
    if (status.online && recovering.current) close();
  }, [open, status.phase, status.online, close]);

  if (!bridge) return children;
  const value = { status, account, profile: accountProfile(account), transport, show, close, refresh, scan, setScan, setAccount };
  return <QQContext.Provider value={value}>
    {children}
    {open && <AccountDialog bridge={bridge} />}
  </QQContext.Provider>;
}

export function QQBanner() {
  const qq = useQQ();
  if (!qq || !['offline', 'login', 'interrupted'].includes(qq.status.phase)) return null;
  const offline = qq.status.phase === 'offline' || qq.account?.dropped;
  return <div className="qq-banner" role="status">
    <span><strong>{qq.status.label}</strong>　{offline ? 'Pippi 暂时无法收发消息。' : qq.status.detail}</span>
    <button className="btn btn-sm" onClick={qq.show}>{offline ? '重新登录' : qq.status.phase === 'login' ? '登录 QQ' : '检查连接'}</button>
  </div>;
}

export function QQStatus() {
  const qq = useQQ();
  if (!qq) return null;
  return <span className="qq-status" title={qq.status.detail}>
    <span className="status-dot" style={{ background: qq.status.online ? 'var(--mint)' : 'var(--amber)' }}/>
    {qq.status.label.startsWith('QQ') ? qq.status.label : 'QQ ' + qq.status.label}
  </span>;
}

export function QQAvatarButton() {
  const qq = useQQ();
  if (!qq) return null;
  const { number, name, src } = qq.profile;
  return <button type="button" className="qq-avatar-button" onClick={qq.show} aria-haspopup="dialog"
    aria-label={'QQ 账号管理，' + qq.status.label}
    title={name + (number ? ' · QQ ' + number : '') + ' · 点击登录或管理账号'}>
    <Avatar key={src} name={name} src={src} size={30}/>
  </button>;
}

function heartbeatText(transport) {
  const time = Date.parse(transport?.lastHeartbeatAt);
  if (!Number.isFinite(time)) return '尚未收到';
  const seconds = Math.max(0, Math.round((Date.now() - time) / 1000));
  return seconds < 60 ? seconds + ' 秒前' : new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
}

function AccountDialog({ bridge }) {
  const { account: current, profile, transport, status, scan, setScan, close, refresh, setAccount } = useQQ();
  const account = current || {};
  const dialog = useRef(null);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState('');
  const [confirmId, setConfirmId] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const active = useRef(false);
  const locked = useRef(false);
  const { number, name, src } = profile;
  const login = status.phase === 'login';
  const offline = status.phase === 'offline';
  const loggedIn = account.phase === 'loggedIn';
  const confirm = confirmId && confirmId === account.sessionId;

  useEffect(() => {
    active.current = true;
    const node = dialog.current;
    node.showModal();
    return () => { active.current = false; node.close(); };
  }, []);
  useEffect(() => {
    setFeedback('');
    setConfirmId('');
  }, [account.sessionId, account.phase]);

  const act = useCallback(async action => {
    if (locked.current) return;
    locked.current = true;
    setBusy(action);
    setFeedback('');
    setConfirmId('');
    if (action === 'refresh') setRefreshing(true);
    try {
      const result = action === 'connect'
        ? await api('/api/onebot/connect', { method: 'POST', timeoutMs: 8000 })
        : await bridge[action](account.sessionId);
      if (!active.current) return;
      if (result.phase) setAccount(result);
      if (result.error) setFeedback(result.error);
      else if (result.submitted) setFeedback('已发起快捷登录，请留意手机上的确认提示。');
      else if (action === 'connect') setFeedback('已请求重新连接 OneBot。');
    } catch {
      if (active.current) setFeedback('操作未完成，请重试。');
    } finally {
      locked.current = false;
      if (active.current) { setBusy(''); setRefreshing(false); refresh(); }
    }
  }, [account.sessionId, bridge, refresh, setAccount]);

  // NapCat usually rotates its own QR. Only ask for a replacement if the
  // same payload remains on screen, or if none arrived after opening the view.
  const initiallyRequested = useRef(false);
  useEffect(() => {
    if (!scan || !login) { initiallyRequested.current = false; return; }
    if (!account.qr && initiallyRequested.current) return;
    const timer = setTimeout(() => {
      initiallyRequested.current = true;
      void act('refresh');
    }, account.qr ? 115000 : 4000);
    return () => clearTimeout(timer);
  }, [scan, login, account.qr, act]);

  return <dialog className="qq-dialog" ref={dialog} aria-labelledby="qq-heading"
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => { if (event.target === event.currentTarget) close(); }}>
    <div className="qq-body">
      <header><h2 id="qq-heading">QQ 账号管理</h2><button className="qq-icon" onClick={close} aria-label="关闭账号管理"><X size={18}/></button></header>
      <div className="qq-profile">
        <Avatar key={src} name={name} src={src} size={52}/>
        <div><strong>{name}</strong><small>{number || '机器人 QQ'}</small></div>
        <span className={'chip ' + (status.online ? 'chip--mint' : 'chip--amber')}>{status.label}</span>
      </div>
      <p>{account.error || status.detail}</p>
      {account.actual && account.expected && account.actual !== account.expected &&
        <p className="qq-note">当前账号与「集成」中填写的 Bot QQ（{account.expected}）不同。</p>}

      {loggedIn && <dl className="qq-health">
        <div><dt>NapCat</dt><dd>运行中</dd></div>
        <div><dt>QQ 登录</dt><dd>已登录</dd></div>
        <div><dt>OneBot WebSocket</dt><dd>{transport?.transportConnected ? '已连接' : '未连接'}</dd></div>
        <div><dt>OneBot HTTP</dt><dd>{transport?.apiReachable == null ? '等待检测' : transport.apiReachable ? '可用' : '不可用'}</dd></div>
        <div><dt>最近心跳</dt><dd>{heartbeatText(transport)}{transport?.heartbeatGood === false ? ' · 异常' : ''}</dd></div>
      </dl>}
      {status.phase === 'stopped' && (account.enabled
        ? <button className="btn btn-primary qq-wide" disabled={!!busy} onClick={() => act('start')}>启动 QQ 服务</button>
        : <p>请先在运行控制里启用 NapCat。</p>)}
      {login && !scan && <div className="qq-options">
        {account.quick && <button className="btn btn-primary" disabled={!!busy} onClick={() => act('quick')}>{busy === 'quick' ? '正在登录…' : '快捷登录'}</button>}
        <button className={'btn' + (account.quick ? '' : ' btn-primary')} disabled={!!busy} onClick={() => { setFeedback(''); setScan(true); }}><QrCode size={16}/> 扫码登录</button>
      </div>}
      {login && scan && <div className="qq-scan">
        <div className="qq-code">{account.qr && !refreshing
          ? <QRCodeSVG value={account.qr} size={212} marginSize={4} level="M" title="QQ 登录二维码"/>
          : <span>正在获取二维码…</span>}</div>
        <p>用手机 QQ 扫码并在手机上确认登录</p>
        <div className="qq-actions">
          <button className="btn btn-sm" disabled={!!busy} onClick={() => act('refresh')}><RefreshCw size={14}/> 刷新二维码</button>
          {account.quick && <button className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => { setScan(false); setFeedback(''); }}>返回快捷登录</button>}
        </div>
      </div>}
      {login && account.loginError && !feedback && <p className="qq-note">QQ 上次登录未完成。如需额外验证，请打开 NapCat WebUI。</p>}
      {feedback && <p className="qq-note" role="status">{feedback}</p>}
      {loggedIn && !status.online && transport && <button className="btn qq-wide" disabled={!!busy} onClick={() => act('connect')}>重新连接 OneBot</button>}
      {confirm && <div className="qq-confirm">
        <strong>重启机器人 QQ？</strong>
        <p>机器人会短暂断开。启动后可在这里登录，其他 QQ 保持运行。</p>
        <div className="qq-actions">
          <button className="btn" onClick={() => setConfirmId('')}>取消</button>
          <button className="btn btn-primary" disabled={!!busy} onClick={() => act('restart')}>重启机器人 QQ</button>
        </div>
      </div>}
      {(account.web || account.canRestart) && <footer>
        {account.web && <button className="qq-link" disabled={!!busy} onClick={() => act('web')}>NapCat WebUI <ExternalLink size={13}/></button>}
        {account.canRestart && !confirm && <button className={offline ? 'btn btn-primary' : 'qq-link'} disabled={!!busy} onClick={() => setConfirmId(account.sessionId)}>
          {busy === 'restart' ? '重启中…' : offline ? '重启并重新登录' : loggedIn ? '重新登录' : '重启机器人 QQ'}
        </button>}
      </footer>}
    </div>
  </dialog>;
}
