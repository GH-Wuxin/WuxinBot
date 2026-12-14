import React, { createContext, useContext, useEffect, useRef } from 'react';
import { ChevronRight, Inbox, Search, X } from 'lucide-react';
import { Glide, dismissDialog } from './motion.jsx';

export const ConsoleContext = createContext(null);
export const useConsole = () => useContext(ConsoleContext);
export const format = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
export const duration = (ms) => (ms == null ? '—' : ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : ms + ' ms');

export function Toggle({ value, onChange, label, disabled = false }) {
  return (
    <button
      className="switch"
      role="switch"
      aria-checked={value}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!value);
      }}
    >
      <i />
    </button>
  );
}
export function More({ children = '查看全部', onClick }) {
  return (
    <button className="more" onClick={onClick}>
      {children}
      <ChevronRight size={15} />
    </button>
  );
}
export function Tabs({ options, value, set, aria = '切换视图' }) {
  return (
    <div className="seg" role="group" aria-label={aria}>
      <Glide selected={value} />
      {options.map(([id, label]) => (
        <button key={id} aria-pressed={value === id} onClick={() => set(id)}>
          {label}
        </button>
      ))}
    </div>
  );
}
export function Empty({ text = '没有匹配的记录' }) {
  return (
    <div className="empty">
      <Inbox size={28} />
      {text}
    </div>
  );
}
export function Badge({ tone = 'normal', children }) {
  return <span className={'badge ' + tone}>{children}</span>;
}
export function Block({ title, actions, children, extra = '' }) {
  return (
    <section className={'panel ' + extra}>
      <div className="phead">
        <h2>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}
export function Row({ title, sub, action, icon: Icon }) {
  return (
    <div className="row">
      {Icon && <Icon size={19} className="weak" />}
      <div>
        <strong>{title}</strong>
        {sub && <small>{sub}</small>}
      </div>
      {action}
    </div>
  );
}
export function SearchField({ value, onChange, placeholder, autoFocus }) {
  return (
    <label className="searchfield">
      <Search size={17} />
      <input
        aria-label={placeholder}
        placeholder={placeholder}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      {value && (
        <button onClick={() => onChange('')} aria-label="清空">
          <X size={15} />
        </button>
      )}
    </label>
  );
}

export function Drawer({ title, close, children, compact = false, wide = false }) {
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    node.querySelector('input')?.focus();
    return () => node.close();
  }, []);
  const dismiss = () => dismissDialog(ref.current, close, compact);
  return (
    <dialog
      ref={ref}
      className={compact ? 'popup' : wide ? 'drawer wide' : 'drawer'}
      aria-label={title}
      onClick={(e) => e.target === ref.current && dismiss()}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
    >
      <div className="drawer-inner">
        <div className="drawerhead">
          <h2>{title}</h2>
          <button className="iconbtn" aria-label="关闭" onClick={dismiss}>
            <X size={19} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function Loading({ resource, children }) {
  if (resource.error)
    return (
      <div className="warning" role="alert">
        {resource.error}
        <button onClick={resource.refresh}>重试</button>
      </div>
    );
  return resource.data ? children : <div className="empty">正在读取…</div>;
}
