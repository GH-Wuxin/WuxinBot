import React, { useEffect, useState } from 'react';
import { ConfirmDialog } from '../../components/ui/index.jsx';

import {
  OWNER_COMMANDS,
  OWNER_DEFAULT_COMMAND_PERMISSIONS,
  isOwnerOnly,
  normalizeCommandPermissions,
} from '../../../server/bot/commands/owner.meta.ts';

const commandLabels = {};
for (const command of OWNER_COMMANDS) {
  const key = command.permissionKey;
  const label =
    command.syntax +
    (command.aliases.length ? '（' + command.aliases.join(' / ') + '）' : '') +
    ' · ' +
    command.description +
    (command.scope === 'global' ? '（群聊和私聊均可）' : '') +
    (command.level ? '（Lv.' + command.level + '）' : '');
  commandLabels[key] = [commandLabels[key], label].filter(Boolean).join(' / ');
}
const matrixRoles = [
  { id: 'guest', label: '群员' },
  { id: 'admin', label: '管理' },
  { id: 'owner', label: '主人' },
];

export function PermissionsPage({ db, saveSettings }) {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [roles, setRoles] = useState(db.settings.commandRoles || []);
  const [permissions, setPermissions] = useState(() =>
    normalizeCommandPermissions(db.settings.commandPermissions, db.settings.commandRoles || [])
  );
  const [permSearch, setPermSearch] = useState('');
  const [roleToRemove, setRoleToRemove] = useState(null);
  const [dirty, setDirty] = useState(false);
  const sortedRoles = [...roles].sort((left, right) => Number(left.level) - Number(right.level));
  const roleOptions = sortedRoles.map((role) => ({ value: role.id, label: `${role.name} Lv.${role.level}` }));
  const levelOf = (id) => {
    if (id === 'owner') return 100;
    const role = sortedRoles.find((entry) => entry.id === id);
    return role ? Number(role.level || 0) : 0;
  };
  const required = (key) =>
    isOwnerOnly(key) ? 'owner' : permissions[key] || OWNER_DEFAULT_COMMAND_PERMISSIONS[key];
  const allowed = (key, roleId) =>
    roleId === 'owner' || (required(key) !== 'owner' && levelOf(required(key)) <= levelOf(roleId));

  useEffect(() => {
    if (dirty) return;
    setRoles(db.settings.commandRoles || []);
    setPermissions(normalizeCommandPermissions(db.settings.commandPermissions, db.settings.commandRoles || []));
  }, [db.settings.commandRoles, db.settings.commandPermissions, dirty]);

  const updateRole = (id, patch) => {
    setDirty(true);
    setRoles((current) => current.map((role) => (role.id === id ? { ...role, ...patch } : role)));
  };
  const addRole = () => {
    setDirty(true);
    setRoles((current) => [...current, { id: `role_${Date.now()}`, name: 'New Role', level: 40, locked: false }]);
  };
  const removeRole = (id) => {
    const role = roles.find((entry) => entry.id === id);
    if (!role || role.locked) return;
    setDirty(true);
    setRoles((current) => current.filter((entry) => entry.id !== id));
    setPermissions((current) =>
      Object.fromEntries(Object.entries(current).map(([key, value]) => [key, value === id ? 'owner' : value]))
    );
  };
  const save = async () => {
    const cleanRoles = roles.map((role) => ({
      id: role.id,
      name: String(role.name || role.id).trim() || role.id,
      level: Math.max(0, Math.min(100, Number(role.level || 0))),
      locked: Boolean(role.locked),
    }));
    setSaving(true);
    setSaveError('');
    try {
      await saveSettings({
        commandRoles: cleanRoles,
        commandPermissions: normalizeCommandPermissions(permissions, cleanRoles),
      });
      setDirty(false);
    } catch (cause) {
      setSaveError(cause.message);
    } finally {
      setSaving(false);
    }
  };
  const filteredCommands = Object.entries(commandLabels).filter(
    ([key, label]) =>
      !permSearch.trim() || label.includes(permSearch.trim()) || key.includes(permSearch.trim().toLowerCase())
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>权限</h1>
          <p>最低权限适用于所有群。个人等级和本群模式也会影响可用指令。</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn btn-primary" disabled={!dirty || saving} onClick={save}>
            保存权限
          </button>
        </div>
      </div>

      {saveError && <div className="warning" role="alert">{saveError}</div>}
      <div className="searchbar" style={{ marginBottom: 16 }}>
        <span className="muted">搜索</span>
        <input
          value={permSearch}
          onChange={(event) => setPermSearch(event.target.value)}
          placeholder="搜索指令，例如 model / 搜索 / 画像"
          aria-label="搜索指令"
        />
        <span className="chip">{filteredCommands.length} 条指令</span>
      </div>

      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th>命令</th>
              <th>说明</th>
              <th>最低权限</th>
              <th>群员</th>
              <th>管理</th>
              <th>主人</th>
            </tr>
          </thead>
          <tbody>
            {filteredCommands.map(([key, label]) => (
              <tr key={key}>
                <td>
                  <b>{key}</b>
                </td>
                <td className="muted">{label}</td>
                <td>
                  <select
                    aria-label={`${label} 最低权限`}
                    value={required(key)}
                    disabled={saving || isOwnerOnly(key)}
                    onChange={(event) => {
                      setDirty(true);
                      setPermissions((current) => ({ ...current, [key]: event.target.value }));
                    }}
                    style={{
                      background: 'var(--panel-2)',
                      border: '1px solid var(--line-strong)',
                      borderRadius: 8,
                      color: 'var(--text)',
                      padding: '5px 8px',
                      fontSize: 12,
                    }}
                  >
                    {roleOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </td>
                {matrixRoles.map((role) => (
                  <td key={role.id}>
                    {allowed(key, role.id) ? <span className="pink">✓</span> : <span className="muted">—</span>}
                  </td>
                ))}
              </tr>
            ))}
            {!filteredCommands.length && (
              <tr>
                <td colSpan="6" className="muted">
                  没有匹配的指令。
                </td>
              </tr>
            )}
          </tbody>
        </table>
        <div className="note" style={{ marginTop: 12 }}>
          保存后对新请求生效。锁定项仅限机器人所有者，等级和群模式还会影响实际可用性。
        </div>
      </div>

      <div className="grid grid-2" style={{ marginTop: 16, alignItems: 'start' }}>
        <div className="card">
          <div className="card-head">
            <span className="card-title">指令用户组</span>
            <span className="muted" style={{ fontSize: 12 }}>
              等级越高，权限越大
            </span>
          </div>
          <div className="rows">
            {sortedRoles.map((role) => (
              <div className="row" key={role.id}>
                <div className="row-main">
                  <input
                    aria-label={`${role.name} 用户组名称`}
                    disabled={saving}
                    value={role.name}
                    onChange={(event) => updateRole(role.id, { name: event.target.value })}
                    style={{
                      background: 'transparent',
                      border: 0,
                      color: 'inherit',
                      font: 'inherit',
                      fontWeight: 650,
                      padding: 0,
                      width: '100%',
                    }}
                  />
                  <div className="row-sub">{role.locked ? '基础组' : role.id}</div>
                </div>
                <input
                  aria-label={`${role.name} 权限等级`}
                  disabled={saving}
                  type="number"
                  min="0"
                  max="100"
                  value={role.level}
                  onChange={(event) => updateRole(role.id, { level: Number(event.target.value) })}
                  style={{
                    width: 64,
                    background: 'var(--panel-2)',
                    border: '1px solid var(--line-strong)',
                    borderRadius: 8,
                    color: 'var(--text)',
                    padding: '5px 8px',
                    textAlign: 'right',
                  }}
                />
                {!role.locked && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={saving}
                    onClick={() => {
                      setRoleToRemove(role);
                    }}
                  >
                    删除
                  </button>
                )}
              </div>
            ))}
          </div>
          <button type="button" className="btn btn-sm" style={{ marginTop: 12 }} disabled={saving} onClick={addRole}>
            添加用户组
          </button>
        </div>

        <div className="card">
          <div className="card-head">
            <span className="card-title">矩阵口径</span>
          </div>
          <div className="note">
            表格里的 ✓
            表示该角色的等级不低于这条指令要求的最低权限。修改「最低权限」会实时改变右侧三列的显示，点右上角「保存权限」写回服务端。
          </div>
          <div className="kv">
            <span>用户组</span>
            <b>{sortedRoles.length} 个</b>
          </div>
          <div className="kv">
            <span>指令</span>
            <b>{Object.keys(commandLabels).length} 条</b>
          </div>
          <div className="kv">
            <span>未保存改动</span>
            <b>{dirty ? '有' : '无'}</b>
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={Boolean(roleToRemove)}
        title="删除用户组？"
        description={roleToRemove ? `删除「${roleToRemove.name}」后，要求该组权限的指令将仅限所有者使用。` : ''}
        confirmLabel="删除用户组"
        onCancel={() => setRoleToRemove(null)}
        onConfirm={() => {
          const target = roleToRemove;
          setRoleToRemove(null);
          if (target) removeRole(target.id);
        }}
      />
    </>
  );
}
