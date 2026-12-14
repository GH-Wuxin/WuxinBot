import React, { useEffect } from 'react';
import { ChevronDown, LoaderCircle } from 'lucide-react';

const cx = (...values) => values.filter(Boolean).join(' ');

export function Button({ variant = 'secondary', size = 'md', loading = false, icon: Icon, className, children, disabled, ...props }) {
  return <button className={cx('ui-button', `ui-button--${variant}`, `ui-button--${size}`, className)} disabled={disabled || loading} {...props}>
    {loading ? <LoaderCircle className="ui-spin" size={16} /> : Icon ? <Icon size={16} /> : null}<span>{children}</span>
  </button>;
}

export function Card({ as: Component = 'section', className, children, ...props }) {
  return <Component className={cx('ui-card', className)} {...props}>{children}</Component>;
}

function Field({ label, hint, error, children, className }) {
  return <label className={cx('ui-field', className)}>{label && <span className="ui-field__label">{label}</span>}{children}{hint && <span className="ui-field__hint">{hint}</span>}{error && <span className="ui-field__error">{error}</span>}</label>;
}

export function Input({ label, hint, error, className, ...props }) {
  return <Field label={label} hint={hint} error={error} className={className}><input className="ui-input" {...props} /></Field>;
}

export function Select({ label, hint, error, options = [], className, ...props }) {
  return <Field label={label} hint={hint} error={error} className={className}><span className="ui-select-shell"><select className="ui-select" {...props}>{options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select><ChevronDown size={15} aria-hidden="true" /></span></Field>;
}

export function Textarea({ label, hint, error, className, ...props }) {
  return <Field label={label} hint={hint} error={error} className={className}><textarea className="ui-textarea" {...props} /></Field>;
}

export function Switch({ checked, onChange, label, description, disabled = false, 'aria-label': ariaLabel }) {
  return <label className={cx('ui-switch', disabled && 'ui-switch--disabled')}><input type="checkbox" checked={checked} onChange={onChange} disabled={disabled} aria-label={ariaLabel || label} /><span className="ui-switch__track"><span /></span><span className="ui-switch__copy"><strong>{label}</strong>{description && <small>{description}</small>}</span></label>;
}

export function ConfirmDialog({ open, title, description, confirmLabel = '确认', busy = false, onConfirm, onCancel }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => { if (event.key === 'Escape' && !busy) onCancel(); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onCancel]);
  if (!open) return null;
  return <div className="modal-root" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onCancel(); }}>
    <div className="modal-back" onClick={() => { if (!busy) onCancel(); }} />
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-dialog-title">
      <h3 id="confirm-dialog-title">{title}</h3>
      <p>{description}</p>
      <div className="modal-actions">
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>取消</button>
        <button type="button" className="btn btn-primary" onClick={onConfirm} disabled={busy}>{busy ? '处理中…' : confirmLabel}</button>
      </div>
    </div>
  </div>;
}
