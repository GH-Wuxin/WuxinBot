import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { identifyNapcat, napcatConfig } from './napcat-instance.mjs';

const qq = value => /^\d{5,12}$/u.test(String(value ?? '')) ? String(value) : '';
const nickname = value => typeof value === 'string' ? value.slice(0, 64) : '';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function configuredAccount(dataDir) {
  try {
    const db = JSON.parse(await fs.readFile(path.join(dataDir, 'db.json'), 'utf8'));
    return qq(db.settings?.selfQq);
  } catch { return ''; }
}

// NapCat returns a QR payload, not an image. It is drawn locally, never opened
// as a link or sent to a remote QR service.
function qrPayload(value) {
  return typeof value === 'string' && value.length <= 1500 && value.length > 0 ? value : '';
}

class LoginFailure extends Error {}
const unavailable = '无法读取 NapCat 登录状态，请检查本机 WebUI。';

export class NapcatSession {
  constructor({ port, token }, request = fetch) {
    this.base = 'http://127.0.0.1:' + port;
    this.hash = createHash('sha256').update(token + '.napcat').digest('hex');
    this.request = request;
    this.credential = '';
    this.retryAfter = 0;
  }

  async post(route, body, credential = '') {
    const response = await this.request(this.base + '/api/' + route, {
      method: 'POST', redirect: 'error', cache: 'no-store',
      headers: { 'Content-Type': 'application/json', ...(credential ? { Authorization: 'Bearer ' + credential } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(route.endsWith('SetQuickLogin') ? 15000 : 4000),
    });
    if (response.status === 401) return { code: -1, message: 'Unauthorized' };
    if (!response.ok) throw new Error('HTTP');
    return response.json();
  }

  async authenticate() {
    if (this.credential) return;
    const error = new LoginFailure('NapCat 管理认证失败，请检查 WebUI 配置。稍后会自动重试。');
    if (Date.now() < this.retryAfter) throw error;
    const result = await this.post('auth/login', { hash: this.hash });
    if (result.code !== 0 || typeof result.data?.Credential !== 'string' || !result.data.Credential) {
      this.retryAfter = Date.now() + 60000;
      throw error;
    }
    this.credential = result.data.Credential;
  }

  async call(method, body = {}, retry = true) {
    await this.authenticate();
    const result = await this.post('QQLogin/' + method, body, this.credential);
    if (result.code === 0) return result.data;
    if (result.message === 'Unauthorized') {
      this.credential = '';
      if (retry && !['SetQuickLogin', 'RefreshQRcode'].includes(method)) return this.call(method, body, false);
    }
    // NapCat may put account details, verification links or credentials in errors.
    throw new Error('NapCat request failed');
  }

  async quickAccount(expected) {
    if (!expected) return null;
    const rows = await this.call('GetQuickLoginListNew').catch(() => this.call('GetQuickLoginList')).catch(() => []);
    if (!Array.isArray(rows)) return null;
    const account = rows.find(row => qq(row?.uin ?? row) === expected && row?.isQuickLogin !== false);
    return account ? { nick: nickname(account.nickName) } : null;
  }
}

export class NapcatLogin {
  constructor({ manager, dataDir, openExternal, request, onDrop = () => {}, config = napcatConfig, account = configuredAccount }) {
    Object.assign(this, { manager, dataDir, openExternal, request, onDrop, config, account });
    this.tail = Promise.resolve();
    this.wasOnline = false;
    this.lastRead = 0;
    this.session = null;
    this.busy = false;
  }

  observe(state) {
    if (state.phase === 'loggedIn') {
      this.wasOnline = true;
      this.notified = false;
    }
    if (['offline', 'login'].includes(state.phase)) {
      if (!this.notified && (this.wasOnline || state.phase === 'offline')) this.onDrop();
      state.dropped = this.wasOnline || state.phase === 'offline' || this.notified === true;
      this.wasOnline = false;
      this.notified = state.dropped;
    }
    return state;
  }

  // Serialize checks with actions. A stale scan or session must not authorize
  // a second click against a replacement process.
  run(action = 'status', sessionId = '', showQr = false) {
    const write = action !== 'status';
    if (write && this.busy) return Promise.resolve({ error: '正在处理上一次操作。' });
    if (write) this.busy = true;
    const next = this.tail.then(() => this.perform(action, sessionId, showQr))
      .catch(error => ({ error: error instanceof LoginFailure ? error.message : unavailable }))
      .finally(() => { if (write) this.busy = false; this.lastRead = Date.now(); });
    this.tail = next.then(() => undefined);
    return next;
  }

  async perform(action, sessionId, showQr) {
    const definition = this.manager.getDefinition('napcat');
    const expected = await this.account(this.dataDir);
    const base = { expected, enabled: !!definition?.enabled, canRestart: false, web: false };
    if (!definition || this.manager.closing) return { ...base, phase: 'stopped' };
    let config;
    try { config = this.config(definition); } catch { /* A new instance may not have written webui.json yet. */ }
    const snapshot = await this.manager.inspect({ napcatOnly: true });
    const instance = identifyNapcat(definition, snapshot, config?.port);
    const previous = this.session;
    if (!config || !instance.identity) this.session = null;
    if (action === 'start' && instance.kind === 'stopped' && base.enabled) {
      await this.manager.start('napcat');
      return { ...base, phase: 'starting' };
    }
    if (instance.kind === 'stopped') return { ...base, phase: 'stopped' };
    if (instance.kind === 'unverified') return { ...base, phase: 'unverified' };
    if (!config) return { ...base, phase: 'config' };
    if (previous?.identity !== instance.identity || previous?.token !== config.token) {
      this.session = { identity: instance.identity, token: config.token, id: randomUUID(), api: new NapcatSession(config, this.request) };
    }
    const { api, id } = this.session;
    const state = { ...base, sessionId: id, web: instance.kind === 'ready', canRestart: base.enabled };
    if (action !== 'status' && id !== sessionId) throw new LoginFailure('QQ 实例已变化，请刷新后再操作。');
    if (action === 'web' && state.web) {
      await this.openExternal(api.base + '/webui/');
      return { done: true };
    }
    if (action === 'restart' && state.canRestart) {
      this.wasOnline = false;
      this.notified = false;
      await this.manager.restartNapcat(instance.identity);
      this.session = null;
      return { ...base, phase: 'starting' };
    }
    if (instance.kind === 'starting') {
      return { ...state, phase: Date.now() - instance.targets[0].createdAt > 45000 ? 'unreachable' : 'starting' };
    }
    let login;
    try {
      login = await api.call('CheckLoginStatus');
      if (typeof login?.isLogin !== 'boolean' || typeof login?.isOffline !== 'boolean') throw new Error('invalid status');
    } catch (error) {
      return { ...state, phase: 'unreachable', error: error instanceof LoginFailure ? error.message : unavailable };
    }
    if (login.isOffline) return this.observe({ ...state, phase: 'offline' });
    if (login.isLogin) {
      const info = await api.call('GetQQLoginInfo').catch(() => null);
      const actual = qq(info?.uin);
      if (!actual) return { ...state, phase: 'unknownAccount' };
      if (info.online === false) return this.observe({ ...state, phase: 'offline' });
      return this.observe({ ...state, phase: 'loggedIn', actual, nick: nickname(info.nick) });
    }
    const quick = await api.quickAccount(expected);
    const result = this.observe({ ...state, phase: 'login', quick: !!quick, nick: quick?.nick || '', loginError: Boolean(login.loginError) });
    if (action === 'quick') {
      if (!quick) throw new LoginFailure('这个账号无法快捷登录，请改用扫码。');
      try { await api.call('SetQuickLogin', { uin: expected }); }
      catch { throw new LoginFailure('快捷登录未完成。请在手机上确认，或改用扫码登录。'); }
      return { ...result, submitted: true };
    }
    if (action === 'refresh') {
      const old = login.qrcodeurl;
      try { await api.call('RefreshQRcode'); }
      catch { throw new LoginFailure('二维码刷新失败，请重试或打开 NapCat WebUI。'); }
      this.session.retiredQr = createHash('sha256').update(qrPayload(old)).digest('hex');
      await sleep(200);
      login.qrcodeurl = (await api.call('GetQQLoginQrcode').catch(() => null))?.qrcode;
    }
    if (showQr || action === 'refresh') {
      const payload = qrPayload(login.qrcodeurl);
      result.qr = createHash('sha256').update(payload).digest('hex') !== this.session.retiredQr ? payload : '';
    }
    return result;
  }
}
