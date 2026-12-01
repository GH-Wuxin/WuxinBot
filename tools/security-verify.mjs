import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wuxin-security-'));
const sharedConfigPath = path.join(dataDir, 'group-bot-config.json');
const port = 19000 + Math.floor(Math.random() * 1000);
const baseUrl = `http://127.0.0.1:${port}`;
const password = 'security-verify-password';
process.env.DATA_DIR = dataDir;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForServer(child) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('security test server startup timeout')), 10_000);
    const onData = (chunk) => {
      if (!String(chunk).includes('server running')) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      if (/EADDRINUSE|SyntaxError|ERR_/.test(text)) {
        clearTimeout(timer);
        reject(new Error(text));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`security test server exited early: ${code}`));
    });
  });
}

async function request(pathname, options = {}) {
  return fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined
  });
}

async function main() {
  const { ensureStore, updateDb } = await import('../server/store.ts');
  const { createBackup } = await import('../server/backup.ts');
  ensureStore();
  updateDb((db) => { db.settings.adminPassword = password; });
  fs.writeFileSync(sharedConfigPath, JSON.stringify({ keep: { yumu: false, kanon: true } }), 'utf8');

  let traversalRejected = false;
  try { createBackup('../escape'); } catch { traversalRejected = true; }
  assert(traversalRejected, 'backup traversal type must be rejected');
  assert(!fs.existsSync(path.join(dataDir, 'escape')), 'backup traversal must not create an outside file');

  const tsxCli = path.resolve('node_modules/tsx/dist/cli.mjs');
  const child = spawn(process.execPath, [tsxCli, 'server/index.ts'], {
    cwd: path.resolve('.'),
    env: { ...process.env, DATA_DIR: dataDir, PORT: String(port), GROUP_BOT_CONFIG_PATH: sharedConfigPath },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await waitForServer(child);

    const anonymous = await request('/api/state');
    assert(anonymous.status === 401, 'anonymous API request must be rejected');

    const wrong = await request('/api/state', { headers: { 'X-Wuxin-Admin-Password': 'wrong' } });
    assert(wrong.status === 401, 'wrong admin password must be rejected');

    const authHeaders = { 'X-Wuxin-Admin-Password': password };
    const invalidSwitch = await request('/api/settings', { method: 'POST', headers: authHeaders, body: { llmEnabled: 'false' } });
    assert(invalidSwitch.status === 400, 'the LLM switch must be a boolean');
    await request('/api/settings', { method: 'POST', headers: authHeaders, body: { llmEnabled: false } });
    const disabled = await (await request('/api/state', { headers: authHeaders })).json();
    assert(disabled.db.settings.llmEnabled === false, 'the LLM switch must stay off after a state refresh');
    assert(disabled.db.settings.globalPaused === false, 'the LLM switch must not change global pause');
    const recalc = await (await request('/api/recalc', { method: 'POST', headers: authHeaders })).json();
    assert(recalc.ok === false && recalc.error === '全局 LLM 已关闭', 'disabled LLM must block manual profile recalculation');
    const enabled = await (await request('/api/settings', { method: 'POST', headers: authHeaders, body: { llmEnabled: true } })).json();
    assert(enabled.db.settings.llmEnabled === true, 'the LLM switch must be reversible');
    const invalidSaving = await request('/api/settings', { method: 'POST', headers: authHeaders, body: { tokenSavingMode: 'true' } });
    assert(invalidSaving.status === 400, 'token saving flag must be a boolean');
    const enabledSaving = await request('/api/settings', { method: 'POST', headers: authHeaders, body: { tokenSavingMode: true } });
    assert(enabledSaving.status === 200, 'token saving flag must save');
    const savingState = await (await request('/api/state', { headers: authHeaders })).json();
    assert(savingState.db.settings.tokenSavingMode === true, 'token saving flag must persist');
    await request('/api/settings', { method: 'POST', headers: authHeaders, body: { tokenSavingMode: false } });
    const authorized = await request('/api/state', { headers: authHeaders });
    assert(authorized.status === 200, 'correct admin password must be accepted');
    const state = await authorized.json();
    assert(state.db.settings.adminPassword === '已设置', 'admin password must remain masked');

    const retiredSearch = await request('/api/search/test-local', { method: 'POST', headers: authHeaders });
    assert(retiredSearch.status === 404, 'retired local search endpoint must be absent');
    for (const method of ['GET', 'POST']) {
      const retiredAnalyze = await request('/api/osu/player/123/analyze', { method, headers: authHeaders });
      assert(retiredAnalyze.status === 404, 'retired player analysis endpoint must be absent: ' + method);
    }
    const oldSettings = await request('/api/settings', { method: 'POST', headers: authHeaders,
      body: { enableWebSearch: true, searchProvider: 'searxng', searchBaseUrl: 'http://127.0.0.1:1', osuSearchEnabled: true } });
    assert(oldSettings.status === 200, 'official search setting must save');
    const afterSearch = await (await request('/api/state', { headers: authHeaders })).json();
    assert(afterSearch.db.settings.osuSearchEnabled === true, 'official search setting must persist');
    assert(!('searchProvider' in afterSearch.db.settings), 'old clients must not restore retired search settings');

    const groupBotConfig = await request('/api/group-bot-config', {
      method: 'POST',
      headers: authHeaders,
      body: { groupId: 'new-group', botId: 'kanon', enabled: false }
    });
    assert(groupBotConfig.status === 200, 'group bot config must save');
    const sharedConfig = JSON.parse(fs.readFileSync(sharedConfigPath, 'utf8'));
    assert(sharedConfig.keep?.yumu === false, 'group bot config must preserve other groups');
    assert(sharedConfig['new-group']?.kanon === false, 'group bot config must write the requested toggle');

    const protoConfig = await request('/api/group-bot-config', {
      method: 'POST',
      headers: authHeaders,
      body: { groupId: '__proto__', botId: 'yumu', enabled: false }
    });
    assert(protoConfig.status === 400, 'unsafe object keys must be rejected by group bot config');
    const protoGroup = await request('/api/groups', {
      method: 'POST',
      headers: authHeaders,
      body: { groupId: '__proto__', enabled: true }
    });
    assert(protoGroup.status === 400, 'unsafe group ids must be rejected by group creation');

    const corruptSharedConfig = '{broken';
    fs.writeFileSync(sharedConfigPath, corruptSharedConfig, 'utf8');
    const corruptSave = await request('/api/group-bot-config', {
      method: 'POST',
      headers: authHeaders,
      body: { groupId: 'new-group', botId: 'kanon', enabled: true }
    });
    assert(corruptSave.status === 500, 'corrupt shared config must fail closed');
    assert(fs.readFileSync(sharedConfigPath, 'utf8') === corruptSharedConfig, 'corrupt shared config must not be overwritten');

    const invalidGroup = await request('/api/groups', {
      method: 'POST',
      headers: authHeaders,
      body: { groupId: '', enabled: true }
    });
    assert(invalidGroup.status === 400, 'empty group id must be rejected');

    const invalidBackup = await request('/api/backups', {
      method: 'POST',
      headers: authHeaders,
      body: { type: '../../outside' }
    });
    assert(invalidBackup.status === 400, 'backup traversal request must be rejected');

    const manualBackup = await request('/api/backups', {
      method: 'POST',
      headers: authHeaders,
      body: { type: 'manual' }
    });
    assert(manualBackup.status === 200, 'manual backup must still work');
    assert(fs.readdirSync(path.join(dataDir, 'backups')).some((name) => /^manual-.*\.json$/.test(name)), 'manual backup must stay inside backups');

    console.log('PASS security: auth, input validation and backup path confinement');
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

main()
  .finally(() => {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
