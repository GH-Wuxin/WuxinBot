import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import net from 'node:net';
import { NapcatLogin, NapcatSession } from '../desktop/napcat-login.mjs';
import { identifyNapcat, napcatConfig, stopNapcatTargets } from '../desktop/napcat-instance.mjs';
import { ProcessManager } from '../desktop/process-manager.mjs';
import { qqStatus } from '../src/lib/qqStatus.js';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop qq '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const profile = path.join(dir, 'bot profile');
  const personal = path.join(dir, 'personal');
  const command = path.join(dir, 'NapCatWinBootMain-patched.exe');
  const exe = path.join(dir, 'QQ.exe');
  const personalExe = path.join(personal, 'QQ.exe');
  for (const folder of [profile, personal, path.join(dir, 'config')]) fs.mkdirSync(folder);
  for (const file of [command, exe, personalExe]) fs.writeFileSync(file, '');
  fs.writeFileSync(path.join(dir, 'config', 'webui.json'), JSON.stringify({ port: 6099, token: 'test-secret' }));
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ settings: { selfQq: '11111' } }));
  const definition = { id: 'napcat', enabled: true, command, cwd: dir, port: 3001, args: ['--user-data-dir=' + profile] };
  const snapshot = {
    processes: [
      { pid: 501, ppid: 10, createdAt: 111, executablePath: command, commandLine: '"' + command + '" "--user-data-dir=' + profile + '"' },
      { pid: 502, ppid: 501, createdAt: 112, executablePath: exe, commandLine: '"' + exe + '" --enable-logging --user-data-dir=' + profile },
      { pid: 503, ppid: 502, createdAt: 113, executablePath: exe, commandLine: 'QQ --type=utility --user-data-dir="' + profile.split(' ')[0] + '" --other' },
      { pid: 504, ppid: 10, createdAt: 112, executablePath: personalExe, commandLine: 'QQ /background' },
    ],
    listeners: [{ address: '0.0.0.0', port: 6099, pid: 503 }],
  };
  const calls = [];
  const login = { isLogin: false, isOffline: false, qrcodeurl: 'fixture-qr', loginError: '' };
  const info = { uin: '11111', nick: 'Pippi', online: true };
  const accounts = [{ uin: '22222', nickName: 'private-name' }, { uin: '11111', nickName: 'Pippi', isQuickLogin: true }];
  let drops = 0;
  const request = async (url, opts) => {
    const action = url.split('/').at(-1);
    assert.equal(opts.redirect, 'error');
    assert.ok(url.startsWith('http://127.0.0.1:6099/api/'));
    const body = JSON.parse(opts.body);
    calls.push({ action, body });
    if (action === 'login') assert.equal(body.hash, createHash('sha256').update('test-secret.napcat').digest('hex'));
    else assert.equal(opts.headers.Authorization, 'Bearer private-session');
    const data = { login: { Credential: 'private-session' }, CheckLoginStatus: login, GetQuickLoginListNew: accounts,
      GetQQLoginInfo: info, SetQuickLogin: null, RefreshQRcode: null, GetQQLoginQrcode: { qrcode: login.qrcodeurl } };
    assert.ok(Object.hasOwn(data, action));
    return Response.json({ code: 0, data: data[action] });
  };
  const manager = {
    getDefinition: () => definition, inspect: async () => snapshot,
    restartNapcat: identity => calls.push({ action: 'restart', identity }),
    start: id => calls.push({ action: 'start', id }),
  };
  const service = new NapcatLogin({ manager, dataDir: dir, request, onDrop: () => drops++,
    openExternal: url => calls.push({ action: 'web', url }) });
  return { dir, definition, snapshot, manager, service, login, info, accounts, calls, drops: () => drops };
}

test('only the configured launcher, QQ main and its helpers are eligible, including paths with spaces', async t => {
  const { definition, snapshot } = fixture(t);
  const instance = identifyNapcat(definition, snapshot, 6099);
  assert.equal(instance.kind, 'ready');
  assert.deepEqual(instance.targets.map(p => p.pid), [501, 502, 503]);
  await stopNapcatTargets(instance.targets, async (file, args) => {
    assert.equal(file, 'powershell.exe');
    const script = args.at(-1);
    assert.doesNotMatch(script, /taskkill|Stop-Process/i);
    const encoded = script.match(/FromBase64String\('([^']+)'/)[1];
    assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64')).map(p => p.pid), [501, 502, 503]);
  });
});

test('wrong PID, profile, ancestry, duplicate listeners or reused PID cannot receive credentials or a stop request', async t => {
  for (const mutate of [
    s => { s.listeners[0].pid = 504; },
    s => s.listeners.push({ ...s.listeners[0], pid: 504 }),
    s => { s.processes[1].commandLine = 'QQ --user-data-dir=personal'; },
    s => { s.processes[2].ppid = 504; },
    s => { s.processes[0].createdAt = 500; },
    s => { s.processes[2].commandLine = 'QQ --type=utility --user-data-dir=other'; },
    s => { s.processes[0].commandLine += ' --user-data-dir=other'; },
  ]) {
    const f = fixture(t);
    mutate(f.snapshot);
    for (const action of ['status', 'quick', 'restart', 'web']) assert.equal((await f.service.run(action)).phase, 'unverified');
    assert.deepEqual(f.calls, []);
  }
  await assert.rejects(new ProcessManager({ configDir: os.tmpdir() }).takeOver('napcat'), /不允许/);
});

test('Desktop can reopen after the launcher exits only with the dedicated main QQ, profile and live listener', async t => {
  const f = fixture(t);
  f.snapshot.processes.shift();
  const identify = () => identifyNapcat(f.definition, f.snapshot, 6099);
  assert.deepEqual(identify().targets.map(row => row.pid), [502, 503]);
  assert.equal((await f.service.run()).canRestart, true);
  const listener = f.snapshot.listeners.pop();
  assert.equal(identify().kind, 'unverified');
  f.snapshot.listeners.push(listener);
  f.snapshot.processes[0].commandLine = 'QQ /background';
  assert.equal(identify().kind, 'unverified');
  f.snapshot.processes.shift();
  assert.equal(identify().kind, 'unverified');
});

test('the active QQ version selects the config even when an older copy exists', t => {
  const f = fixture(t);
  const base = path.join(f.dir, 'versions', '9.9.26-44498', 'resources', 'app', 'napcat', 'config');
  fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(f.dir, 'versions/config.json'), JSON.stringify({ curVersion: '9.9.26-44498' }));
  fs.writeFileSync(path.join(base, 'webui.json'), JSON.stringify({ port: 7123, token: 'another' }));
  assert.equal(napcatConfig(f.definition).port, 7123);
});

test('status stays private, quick login is explicit and scoped, WebUI link has no credentials', async t => {
  const f = fixture(t);
  const state = await f.service.run();
  assert.equal(state.phase, 'login');
  assert.equal(state.quick, true);
  assert.doesNotMatch(JSON.stringify(state), /private|secret|fixture-qr|22222/);
  assert.equal((await f.service.run('status', '', true)).qr, 'fixture-qr');
  assert.equal(f.calls.some(c => c.action === 'SetQuickLogin'), false);
  const first = f.service.run('quick', state.sessionId);
  assert.ok((await f.service.run('quick', state.sessionId)).error);
  assert.equal((await first).submitted, true);
  assert.deepEqual(f.calls.filter(c => c.action === 'SetQuickLogin').map(c => c.body), [{ uin: '11111' }]);
  await f.service.run('web', state.sessionId);
  assert.equal(f.calls.at(-1).url, 'http://127.0.0.1:6099/webui/');
  f.accounts.pop();
  assert.ok((await f.service.run('quick', state.sessionId)).error);
  assert.equal(f.calls.filter(c => c.action === 'login').length, 1);
});

test('a stale QR disappears on refresh, rotates locally and disappears on login', async t => {
  const f = fixture(t);
  const state = await f.service.run();
  assert.equal((await f.service.run('refresh', state.sessionId)).qr, '');
  f.login.qrcodeurl = 'new-code';
  assert.equal((await f.service.run('status', '', true)).qr, 'new-code');
  f.login.isLogin = true;
  const online = await f.service.run('status', '', true);
  assert.equal(online.phase, 'loggedIn');
  assert.equal(online.qr, undefined);
  f.info.uin = '22222';
  const other = await f.service.run();
  assert.equal(other.actual, '22222');
  assert.equal(other.expected, '11111');
  assert.equal(other.phase, 'loggedIn');
});

test('kick notifies once until online again, without auto-login, restart or a second notification on stale state', async t => {
  const f = fixture(t);
  f.login.isLogin = true;
  await f.service.run();
  f.login.isLogin = false;
  f.login.isOffline = true;
  const offline = await f.service.run();
  assert.equal(offline.phase, 'offline');
  await f.service.run();
  assert.equal(f.drops(), 1);
  assert.ok(!f.calls.some(c => ['SetQuickLogin', 'restart', 'RefreshQRcode'].includes(c.action)));
  f.login.isOffline = false;
  f.login.isLogin = true;
  await f.service.run();
  f.login.isLogin = false;
  await f.service.run();
  assert.equal(f.drops(), 2);
  f.snapshot.processes[2].createdAt++;
  assert.ok((await f.service.run('restart', offline.sessionId)).error);
  assert.ok(!f.calls.some(c => c.action === 'restart'));
  const updated = await f.service.run();
  await f.service.run('restart', updated.sessionId);
  assert.equal(f.calls.at(-1).action, 'restart');
});

test('WebUI credential expires independently of QQ and failed actions are never replayed', async () => {
  const calls = [];
  const session = new NapcatSession({ port: 6099, token: 'test' }, async url => {
    const op = url.split('/').at(-1);
    calls.push(op);
    if (op === 'login') return Response.json({ code: 0, data: { Credential: 'private' } });
    if (calls.length === 4) return Response.json({ code: 0, data: 'ok' });
    return Response.json({ code: -1, message: 'Unauthorized' });
  });
  assert.equal(await session.call('CheckLoginStatus'), 'ok');
  await assert.rejects(session.call('SetQuickLogin'));
  assert.deepEqual(calls, ['login', 'CheckLoginStatus', 'login', 'CheckLoginStatus', 'SetQuickLogin']);
});

test('service start works without WuxinBot and only starts NapCat', async t => {
  const f = fixture(t);
  f.snapshot.processes.splice(0, 3);
  f.snapshot.listeners = [];
  assert.equal((await f.service.run()).phase, 'stopped');
  assert.equal((await f.service.run('start')).phase, 'starting');
  assert.deepEqual(f.calls, [{ action: 'start', id: 'napcat' }]);
});

test('QQ, OneBot and heartbeat are reported independently', () => {
  const account = { phase: 'loggedIn' };
  const good = { transportConnected: true, apiReachable: true, accountOnline: true, heartbeatFresh: true, heartbeatGood: true };
  assert.equal(qqStatus(account, null).phase, 'backend');
  assert.equal(qqStatus(account, good).phase, 'online');
  for (const key of Object.keys(good)) {
    const bad = { ...good, [key]: false };
    assert.equal(qqStatus(account, bad).phase, 'connecting');
    assert.equal(qqStatus(account, bad, true).phase, 'interrupted');
  }
  assert.equal(qqStatus({ phase: 'offline' }, good).online, false);
});

test('Windows restarts only the isolated bot and never waits for a OneBot port to start the next service',
  { skip: process.platform !== 'win32', timeout: 65000 }, async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq process '));
    const profile = path.join(dir, 'bot profile');
    const personal = path.join(dir, 'personal');
    for (const folder of [profile, personal, path.join(dir, 'config')]) fs.mkdirSync(folder);
    const launcher = path.join(dir, 'NapCatWinBootMain.exe');
    const bot = path.join(dir, 'QQ.exe');
    const other = path.join(personal, 'QQ.exe');
    for (const file of [launcher, bot, other]) fs.copyFileSync(process.execPath, file);
    const reserve = net.createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const port = reserve.address().port;
    await new Promise(resolve => reserve.close(resolve));
    fs.writeFileSync(path.join(dir, 'config', 'webui.json'), JSON.stringify({ port, token: 'fixture' }));
    const script = path.join(dir, 'fixture.cjs');
    fs.writeFileSync(script, [
      "const {spawn}=require('node:child_process');",
      "const run=(...args)=>spawn(" + JSON.stringify(bot) + ",[__filename,...args],{windowsHide:true,stdio:'ignore'});",
      "if(process.argv[2]==='--type=utility')require('node:net').createServer(s=>s.end()).listen(" + port + ",'127.0.0.1');",
      "else if(process.argv[2]==='main')run('--type=utility');",
      "else run('main',process.argv[2]);",
      "setInterval(()=>{},1000);",
    ].join('\n'));
    const unrelated = spawn(other, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true, stdio: 'ignore' });
    const definitions = [
      { id: 'napcat', label: 'bot fixture', enabled: true, command: launcher, cwd: dir, port: null,
        args: [script, '--user-data-dir=' + profile] },
      { id: 'next', label: 'next', enabled: true, command: process.execPath, cwd: dir, args: ['-e', 'setInterval(()=>{},1000)'] },
    ];
    const manager = new ProcessManager({ configDir: dir, projectRoot: dir, buildDefinitions: () => definitions });
    const identify = async () => identifyNapcat(definitions[0], await manager.inspect(), port);
    async function ready() {
      for (let i = 0; i < 8; i++) {
        const instance = await identify();
        if (instance.kind === 'ready') return instance;
        await delay(200);
      }
      throw new Error('Fixture did not start');
    }
    try {
      await manager.initialize();
      const results = await manager.startAll();
      assert.equal(results[0].result?.starting, true, JSON.stringify(results));
      assert.equal(results[1].ok, true);
      const first = await ready();
      assert.equal(first.targets.length, 3);
      assert.ok(!first.targets.some(row => row.pid === unrelated.pid));
      await assert.rejects(manager.restartNapcat('stale'));
      await manager.restartNapcat(first.identity);
      const second = await ready();
      assert.notEqual(first.identity, second.identity);
      assert.equal(unrelated.exitCode, null);
      assert.equal(manager.children.get('next').exitCode, null);
      await manager.stop('napcat');
      assert.equal((await identify()).kind, 'stopped');
      assert.equal(unrelated.exitCode, null);
    } finally {
      await manager.shutdown();
      if (unrelated.exitCode === null) {
        const exited = once(unrelated, 'exit');
        unrelated.kill();
        await exited;
      }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
