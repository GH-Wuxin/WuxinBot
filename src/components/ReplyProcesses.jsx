import React, { useEffect, useRef, useState } from 'react';
import { Square } from 'lucide-react';
import { usePollingResource } from '../app/polling.js';
import { api } from '../lib/api.js';

async function loadProcesses(signal) {
  const result = await api('/api/reply-processes', { signal, timeoutMs: 8000 });
  // Count locally from the server's elapsed time, independent of clock skew.
  return {
    received: performance.now(),
    rows: (result.processes || []).filter((row) => !row.aborted),
  };
}

function elapsedLabel(elapsed) {
  const seconds = Math.floor(elapsed / 1000);
  const minutes = Math.floor(seconds / 60);
  return (minutes ? minutes + ' 分 ' : '') + (seconds % 60) + ' 秒';
}

export function ReplyProcesses({ groups = [] }) {
  const { data, error, refresh } = usePollingResource(loadProcesses, 2000);
  const pending = useRef(new Set());
  const [stopping, setStopping] = useState([]);
  const [problem, setProblem] = useState('');
  const rows = data?.rows || [];
  const running = rows.length > 0;
  const [now, tick] = useState(() => performance.now());

  useEffect(() => {
    if (!running) return;
    const clock = setInterval(() => {
      if (!document.hidden) tick(performance.now());
    }, 1000);
    return () => clearInterval(clock);
  }, [running]);

  async function abort(id) {
    if (pending.current.has(id)) return;
    pending.current.add(id);
    setStopping([...pending.current]);
    setProblem('');
    try {
      await api('/api/reply-processes/' + encodeURIComponent(id) + '/abort', {
        method: 'POST',
        timeoutMs: 8000,
      });
    } catch (cause) {
      setProblem(cause.message || '中止失败');
    } finally {
      await refresh();
      pending.current.delete(id);
      setStopping([...pending.current]);
    }
  }

  if (!rows.length && !error && !problem) return null;
  return (
    <section className="reply-queue" aria-label="正在回复">
      <header>
        <h2>正在回复</h2>
        <small>中止只影响选中的一轮，已发出的消息会保留。</small>
      </header>
      {error && (
        <div role="alert">
          读取失败，{error} <button onClick={refresh}>重试</button>
        </div>
      )}
      {problem && (
        <div role="alert">
          {problem} <button onClick={() => setProblem('')}>关闭</button>
        </div>
      )}
      {rows.map((row) => {
        const group = groups.find((g) => String(g.groupId) === String(row.groupId));
        const name = row.nickname || row.userId || '未知成员';
        const room = !row.groupId || row.groupId === 'private' ? '私聊' : group?.name || '群 ' + row.groupId;
        const busy = stopping.includes(row.id);
        return (
          <div className="reply-job" key={row.id}>
            <div>
              <b>{name}</b>
              <small>{room}</small>
            </div>
            <span>{row.stage}</span>
            <span>{elapsedLabel(Number(row.elapsedMs || 0) + Math.max(0, now - data.received))}</span>
            <button
              type="button"
              title={'中止给' + name + '的本轮回复'}
              disabled={busy}
              onClick={() => abort(row.id)}
            >
              <Square size={12} />
              {busy ? '中止中…' : '中止回复'}
            </button>
          </div>
        );
      })}
    </section>
  );
}
