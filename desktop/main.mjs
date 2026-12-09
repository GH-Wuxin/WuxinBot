import { app, BrowserWindow, ipcMain, Notification, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProcessManager } from './process-manager.mjs';
import { NapcatLogin } from './napcat-login.mjs';
import {
  desktopAllowedOrigins,
  desktopDocumentIdentity,
  isAllowedDesktopUrl,
  isTrustedDesktopFrame,
} from './ipc-guard.mjs';
import { resolveApiRequest, MAX_API_RESPONSE_BYTES } from './api-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(__dirname, '..');
const packagedRoot = path.join(process.resourcesPath, 'app.asar.unpacked');
const projectRoot = process.env.WUXIN_PROJECT_ROOT || (app.isPackaged ? packagedRoot : sourceRoot);
// Explicit paths and a quiet startup allow local maintenance without taking focus.
// A deployment can bind its data independently of the launching user's AppData
// (including Windows packaged-app filesystem virtualization).
const deploymentPathsFile = path.join(process.resourcesPath, 'wuxin-paths.json');
const deploymentPaths = app.isPackaged && fs.existsSync(deploymentPathsFile)
  ? JSON.parse(fs.readFileSync(deploymentPathsFile, 'utf8')) : {};
function deploymentDirectory(key) {
  const value = deploymentPaths[key];
  if (value === undefined) return '';
  if (typeof value !== 'string' || !path.isAbsolute(value) || !fs.statSync(value).isDirectory()) {
    throw new Error(`Invalid deployment data directory: ${key}`);
  }
  return fs.realpathSync.native(value);
}
const deploymentDesktopData = deploymentDirectory('desktopDataDir');
const deploymentProductionData = deploymentDirectory('productionDataDir');
if (deploymentProductionData) {
  process.env.WUXIN_PRODUCTION_DATA_DIR ||= deploymentProductionData;
  process.env.DATA_DIR ||= deploymentProductionData;
}
const desktopDataPath = path.resolve(process.env.WUXIN_DESKTOP_DATA_DIR || deploymentDesktopData || app.getPath('userData'));
app.setPath('userData', fs.existsSync(desktopDataPath) ? fs.realpathSync.native(desktopDataPath) : desktopDataPath);
const startHidden = process.env.WUXIN_DESKTOP_START_HIDDEN === '1';
const devUrl = process.env.WUXIN_DEV_SERVER_URL || '';
const productionApi = 'http://127.0.0.1:8787';
const packagedIndex = path.join(projectRoot, 'dist', 'index.html');
process.env.WUXIN_DESKTOP_API_BASE = devUrl ? '' : productionApi;
process.env.WUXIN_DESKTOP_API_TRANSPORT = devUrl ? 'fetch' : 'bridge';
// IPC senders and navigation must stay on an explicitly trusted document
// (S01 layer 1). An API origin is not trusted wholesale; the loopback root is
// listed only as the explicit last-resort fallback document.
const allowedOrigins = desktopAllowedOrigins({
  devUrl,
  packagedIndex: devUrl ? '' : packagedIndex,
  fallbackUrl: devUrl ? '' : productionApi,
});

let mainWindow = null;
let manager = null;
let quitting = false;
let shutdownPromise = null;
let diagnosticLogPath = null;
let qqLogin = null;
let qqMonitor = null;
let qqNotification = null;

function log(message) {
  const line = `[desktop] ${message}`;
  console.log(line);
  if (!diagnosticLogPath) return;
  try { fs.appendFileSync(diagnosticLogPath, `${new Date().toISOString()} ${line}\n`); } catch { /* logging must not block startup */ }
}

function sendLog(message) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('runtime:log', message);
}

function autoLaunchState() {
  try { return Boolean(app.getLoginItemSettings().openAtLogin); } catch { return false; }
}

function runtimeBuildIdentity() {
  const version = app.getVersion();
  if (!app.isPackaged) return `${version} (source)`;
  try {
    const stat = fs.statSync(path.join(process.resourcesPath, 'app.asar'));
    return `${version} (asar:${Math.trunc(stat.mtimeMs)})`;
  } catch {
    return `${version} (packaged)`;
  }
}

function setAutoLaunch(enabled) {
  const args = process.defaultApp ? [app.getAppPath()] : [];
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    path: process.execPath,
    args,
    openAsHidden: false,
  });
  return autoLaunchState();
}

async function loadUrlWithRetry(url, attempts = 16) {
  let lastError = null;
  for (let index = 0; index < attempts; index += 1) {
    try {
      await mainWindow.loadURL(url);
      const title = await mainWindow.webContents.executeJavaScript('document.title', true);
      if (title === 'Error') throw new Error('服务器根路径返回了浏览器错误页');
      return true;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (lastError) log(`无法加载 ${url}：${lastError.message || lastError}`);
  return false;
}

async function loadConsole() {
  const localIndex = packagedIndex;
  // QQ login and process controls must work even before the API starts.
  if (!devUrl && fs.existsSync(localIndex)) {
    log(`加载本地控制台：${localIndex}`);
    try {
      await mainWindow.loadFile(localIndex);
      log(`本地控制台已加载：${localIndex}`);
      return;
    } catch (error) {
      log(`本地控制台加载失败：${error.message || error}`);
    }
  }
  const preferredUrl = devUrl || productionApi;
  log(`加载控制台：${preferredUrl}`);
  const loaded = await loadUrlWithRetry(preferredUrl, devUrl ? 12 : (manager?.settings.startOnOpen ? 20 : 3));
  if (loaded) { log(`控制台已加载：${preferredUrl}`); return; }
  log(`控制台无法加载：${preferredUrl}`);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    show: !startHidden,
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    title: 'WuxinBot · Desktop',
    icon: path.join(projectRoot, 'dist', 'icon.png'),
    backgroundColor: '#0e0e10',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // The renderer reaches the loopback API exclusively through the guarded
      // main-process bridge above, so same-origin policy stays enforced; the
      // file:// entry and every page it shows are local (S01 layer 2).
      webSecurity: true,
    },
  });
  const contents = mainWindow.webContents;
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    log(`渲染器加载失败：code=${errorCode} description=${errorDescription} url=${validatedURL} mainFrame=${isMainFrame}`);
  });
  contents.on('did-finish-load', () => log(`渲染器完成加载：${contents.getURL()}`));
  contents.on('render-process-gone', (_event, details) => {
    log(`渲染器进程结束：reason=${details.reason} exitCode=${details.exitCode}`);
    closeSseStreamsForWebContents(contents);
  });
  // By the window's 'closed' event Electron has destroyed its native handle.
  // Stream cleanup only needs the original sender identity.
  contents.once('destroyed', () => closeSseStreamsForWebContents(contents));
  contents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 2) log(`渲染器控制台：${message} (${sourceId}:${line})`);
  });
  mainWindow.on('unresponsive', () => log('窗口无响应'));
  // External content never opens inside the app: http(s) targets go to the
  // system browser (this keeps the Codex OAuth flow working through the
  // Models page's fallback), everything else is denied (S01).
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      if (target.protocol === 'http:' || target.protocol === 'https:') {
        void shell.openExternal(url);
        return { action: 'deny' };
      }
    } catch { /* fall through to deny */ }
    log(`已阻止弹窗打开：${url}`);
    return { action: 'deny' };
  });
  contents.on('will-frame-navigate', (event, url, isMainFrame) => {
    if (!(isMainFrame && isAllowedDesktopUrl(url, allowedOrigins))) {
      event.preventDefault();
      log(`已阻止导航到未授权页面：${url} mainFrame=${isMainFrame}`);
      return;
    }
    closeSseStreamsForFrame(contents, contents.mainFrame);
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  void loadConsole();
}

async function shutdownManagedProcesses() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    if (!manager) return;
    const settings = manager.settings;
    if (settings.stopOnClose !== false) {
      log('窗口关闭，停止本窗口启动的进程');
    }
    await manager.shutdown();
  })();
  return shutdownPromise;
}

function isTrustedIpcSender(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  return isTrustedDesktopFrame({
    mainWebContents: mainWindow.webContents,
    sender: event?.sender,
    senderFrame: event?.senderFrame,
    trust: allowedOrigins,
  });
}

// Every runtime IPC handler goes through this guard: a compromised or foreign
// renderer (other origins, iframes, foreign windows) must not reach process
// management (S01 layer 1).
function guardIpc(handler) {
  return (event, ...args) => {
    if (!isTrustedIpcSender(event)) {
      log(`已拒绝未授权来源的 IPC 调用：${event?.senderFrame?.url || 'unknown'}`);
      throw new Error('DESKTOP_IPC_UNTRUSTED_SENDER');
    }
    return handler(event, ...args);
  };
}

function notifyQQDrop() {
  if (!mainWindow || mainWindow.isDestroyed() || quitting || !Notification.isSupported()) return;
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) return;
  qqNotification?.close();
  qqNotification = new Notification({
    title: 'Pippi 的 QQ 已掉线',
    body: '点击打开 WuxinBot，重新登录机器人账号。',
    icon: path.join(projectRoot, 'dist', 'icon.png'),
  });
  qqNotification.on('click', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('qq:open');
  });
  qqNotification.show();
}

function registerIpc() {
  const loginDocuments = desktopAllowedOrigins({ devUrl, packagedIndex: devUrl ? '' : packagedIndex });
  ipcMain.handle('qq:login', guardIpc((event, action, sessionId, showQr) => {
    if (!isAllowedDesktopUrl(event.senderFrame.url, loginDocuments)
      || !['status', 'start', 'quick', 'refresh', 'restart', 'web'].includes(action)) {
      throw new Error('QQ_LOGIN_NOT_ALLOWED');
    }
    return qqLogin.run(action, String(sessionId || ''), showQr === true);
  }));
  ipcMain.handle('runtime:state', guardIpc(() => manager.state()));
  ipcMain.handle('runtime:start', guardIpc((_event, id) => manager.start(String(id))));
  ipcMain.handle('runtime:stop', guardIpc((_event, id) => manager.stop(String(id))));
  ipcMain.handle('runtime:restart', guardIpc((_event, id) => manager.restart(String(id))));
  ipcMain.handle('runtime:takeover', guardIpc((_event, id) => manager.takeOver(String(id))));
  ipcMain.handle('runtime:start-all', guardIpc(() => manager.startAll()));
  ipcMain.handle('runtime:stop-all', guardIpc(() => manager.stopAll()));
  ipcMain.handle('runtime:restart-all', guardIpc(() => manager.restartAll()));
  ipcMain.handle('runtime:update-settings', guardIpc((_event, patch) => manager.updateSettings(patch)));
  ipcMain.handle('runtime:update-process', guardIpc((_event, id, patch) => manager.updateProcess(String(id), patch || {})));
  ipcMain.handle('runtime:get-auto-launch', guardIpc(() => autoLaunchState()));
  ipcMain.handle('runtime:set-auto-launch', guardIpc(async (_event, enabled) => {
    const value = setAutoLaunch(Boolean(enabled));
    await manager.updateSettings({ autoLaunch: value });
    return value;
  }));
  ipcMain.handle('window:minimize', guardIpc(() => mainWindow?.minimize()));
  ipcMain.handle('window:close', guardIpc(() => mainWindow?.close()));
  registerApiBridgeIpc();
}

// The renderer reaches the loopback bot API only through this guarded bridge,
// so webSecurity stays enabled: targets are pinned to the loopback API base,
// /api/* paths, fixed methods, and an allowlisted header set (S01 layer 2).
const httpRequests = new Map();
const pendingHttpCancels = new Map();
const HTTP_CANCEL_TTL_MS = 30_000;
const MAX_PENDING_HTTP_CANCELS = 512;
const sseStreams = new Map();
const MAX_SSE_STREAMS = 8;
let sseSequence = 0;

function normalizeHttpRequestId(value) {
  const id = String(value ?? '');
  return /^[A-Za-z0-9._:-]{1,128}$/u.test(id) ? id : null;
}

function httpRequestKey(sender, requestId) {
  return `${sender?.id ?? 'unknown'}:${requestId}`;
}

function prunePendingHttpCancels() {
  const now = Date.now();
  for (const [key, expiresAt] of pendingHttpCancels) {
    if (expiresAt <= now) pendingHttpCancels.delete(key);
  }
  while (pendingHttpCancels.size > MAX_PENDING_HTTP_CANCELS) {
    const oldest = pendingHttpCancels.keys().next().value;
    if (oldest === undefined) break;
    pendingHttpCancels.delete(oldest);
  }
}

function abortedApiResponse(controller, timeoutMs) {
  const timedOut = controller.signal.reason === 'timeout';
  return {
    status: 0,
    body: JSON.stringify({
      ok: false,
      code: timedOut ? 'TIMEOUT' : 'ABORT_ERR',
      error: timedOut ? `请求超时（${Math.round(timeoutMs / 1000)} 秒）` : '请求已取消',
    }),
  };
}

function sameSseOwner(entry, event) {
  const frame = event?.senderFrame;
  return entry?.sender === event?.sender
    && entry?.senderFrame === frame
    && entry?.document === desktopDocumentIdentity(frame?.url);
}

function closeSseEntry(entry) {
  if (!entry || entry.state === 'closed') return false;
  entry.state = 'closed';
  entry.controller.abort('client');
  if (sseStreams.get(entry.id) === entry) sseStreams.delete(entry.id);
  return true;
}

function closeSseStreamsForWebContents(webContents) {
  if (!webContents) return;
  for (const entry of sseStreams.values()) {
    if (entry.sender === webContents) closeSseEntry(entry);
  }
}

function closeSseStreamsForFrame(webContents, frame) {
  if (!webContents || !frame) return;
  for (const entry of sseStreams.values()) {
    if (entry.sender === webContents && entry.senderFrame === frame) closeSseEntry(entry);
  }
}

function closeAllSseStreams() {
  for (const entry of sseStreams.values()) closeSseEntry(entry);
}

async function runSseStream(entry) {
  try {
    const response = await fetch(entry.url, {
      headers: entry.headers,
      cache: 'no-store',
      signal: entry.controller.signal,
    });
    if (entry.state === 'closed') return;
    if (!response.ok || !response.body) throw new Error(`实时追踪连接失败 (${response.status})`);
    sendToSender(entry.sender, `api:sse:${entry.id}`, { type: 'open', status: response.status });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    while (entry.state !== 'closed' && !entry.controller.signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      if (entry.state !== 'closed') {
        sendToSender(entry.sender, `api:sse:${entry.id}`, { type: 'chunk', text: decoder.decode(value, { stream: true }) });
      }
    }
    if (entry.state !== 'closed') sendToSender(entry.sender, `api:sse:${entry.id}`, { type: 'end' });
  } catch (error) {
    if (entry.state !== 'closed' && !entry.controller.signal.aborted) {
      sendToSender(entry.sender, `api:sse:${entry.id}`, { type: 'error', message: String(error?.message || error) });
    }
  } finally {
    entry.state = 'closed';
    if (sseStreams.get(entry.id) === entry) sseStreams.delete(entry.id);
  }
}

function sendToSender(sender, channel, payload) {
  try {
    if (!sender.isDestroyed()) sender.send(channel, payload);
  } catch { /* renderer gone mid-stream */ }
}

function registerApiBridgeIpc() {
  ipcMain.handle('api:request', guardIpc(async (event, request = {}) => {
    const { url, method, headers } = resolveApiRequest({
      apiBase: productionApi, url: request?.url, method: request?.method, headers: request?.headers,
    });
    const timeoutMs = Math.max(1000, Math.min(120_000, Number(request?.timeoutMs) || 60_000));
    const requestId = normalizeHttpRequestId(request?.requestId);
    const requestKey = requestId ? httpRequestKey(event.sender, requestId) : null;
    const controller = new AbortController();
    prunePendingHttpCancels();
    if (requestKey && httpRequests.has(requestKey)) throw new Error('重复的 API requestId');
    if (requestKey && pendingHttpCancels.delete(requestKey)) controller.abort('client');
    if (requestKey) httpRequests.set(requestKey, { sender: event.sender, controller });
    const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
    timer.unref?.();
    try {
      if (controller.signal.aborted) return abortedApiResponse(controller, timeoutMs);
      const response = await fetch(url, {
        method,
        headers,
        body: typeof request?.body === 'string' ? request.body : undefined,
        signal: controller.signal,
      });
      const bytes = await response.arrayBuffer();
      if (controller.signal.aborted) return abortedApiResponse(controller, timeoutMs);
      if (bytes.byteLength > MAX_API_RESPONSE_BYTES) {
        return { status: 502, body: JSON.stringify({ ok: false, error: 'API bridge response too large' }) };
      }
      return { status: response.status, body: Buffer.from(bytes).toString('utf8') };
    } catch (error) {
      if (controller.signal.aborted) return abortedApiResponse(controller, timeoutMs);
      if (error?.name === 'AbortError') {
        return { status: 0, body: JSON.stringify({ ok: false, error: `请求超时（${Math.round(timeoutMs / 1000)} 秒）` }) };
      }
      return { status: 0, body: JSON.stringify({ ok: false, error: String(error?.message || error) }) };
    } finally {
      clearTimeout(timer);
      if (requestKey && httpRequests.get(requestKey)?.controller === controller) httpRequests.delete(requestKey);
      if (requestKey) pendingHttpCancels.delete(requestKey);
    }
  }));

  ipcMain.handle('api:request:cancel', guardIpc((event, rawRequestId) => {
    const requestId = normalizeHttpRequestId(rawRequestId);
    if (!requestId) return false;
    const requestKey = httpRequestKey(event.sender, requestId);
    prunePendingHttpCancels();
    const active = httpRequests.get(requestKey);
    if (active) {
      active.controller.abort('client');
      return true;
    }
    pendingHttpCancels.set(requestKey, Date.now() + HTTP_CANCEL_TTL_MS);
    prunePendingHttpCancels();
    return true;
  }));

  ipcMain.handle('api:sse:open', guardIpc(async (event, request = {}) => {
    const { url, headers } = resolveApiRequest({
      apiBase: productionApi, url: request?.url, method: 'GET', headers: request?.headers,
    });
    if (sseStreams.size >= MAX_SSE_STREAMS) throw new Error('实时追踪连接数已达上限');
    const document = desktopDocumentIdentity(event?.senderFrame?.url);
    if (!document) throw new Error('实时追踪来源文档无效');
    sseSequence += 1;
    const id = `sse-${sseSequence}`;
    sseStreams.set(id, {
      id,
      sender: event.sender,
      senderFrame: event.senderFrame,
      document,
      url,
      headers,
      controller: new AbortController(),
      state: 'opening',
      listening: false,
    });
    return { id };
  }));

  ipcMain.handle('api:sse:listen', guardIpc((event, id) => {
    const entry = sseStreams.get(String(id));
    if (!entry || !sameSseOwner(entry, event)) return false;
    if (entry.state === 'closed') return false;
    if (entry.listening) return true;
    entry.listening = true;
    entry.state = 'active';
    void runSseStream(entry);
    return true;
  }));

  ipcMain.handle('api:sse:close', guardIpc((event, id) => {
    const entry = sseStreams.get(String(id));
    if (!entry) return true;
    if (!sameSseOwner(entry, event)) return false;
    closeSseEntry(entry);
    return true;
  }));
}

async function boot() {
  await app.whenReady();
  diagnosticLogPath = path.join(app.getPath('userData'), 'desktop-main.log');
  try { fs.writeFileSync(diagnosticLogPath, ''); } catch { /* continue without file logging */ }
  log(`启动：build=${runtimeBuildIdentity()} isPackaged=${app.isPackaged} appPath=${app.getAppPath()} projectRoot=${projectRoot}`);
  manager = new ProcessManager({
    projectRoot,
    configDir: app.getPath('userData'),
    onLog: sendLog,
  });
  await manager.initialize();
  if (process.platform === 'win32') app.setAppUserModelId('local.wuxinbot.desktop');
  qqLogin = new NapcatLogin({
    manager,
    dataDir: process.env.DATA_DIR || process.env.WUXIN_PRODUCTION_DATA_DIR || path.join(app.getPath('appData'), 'Wuxin'),
    openExternal: url => shell.openExternal(url),
    onDrop: notifyQQDrop,
  });
  // Chromium throttles hidden windows. Keep watching in the main process,
  // without polling twice when an open console is already checking the account.
  qqMonitor = setInterval(() => {
    if (Date.now() - qqLogin.lastRead > 9000 && !qqLogin.busy) void qqLogin.run();
  }, 12000);
  qqMonitor.unref();
  registerIpc();
  const storedAutoLaunch = autoLaunchState();
  if (storedAutoLaunch !== manager.settings.autoLaunch) await manager.updateSettings({ autoLaunch: storedAutoLaunch });

  createWindow();
  if (manager.settings.startOnOpen || process.env.WUXIN_DESKTOP_START_ALL === '1') {
    log('按设置启动已启用组件');
    void manager.startAll({ onlyAutoStart: process.env.WUXIN_DESKTOP_START_ALL !== '1' });
  }
}

const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  app.on('before-quit', (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    clearInterval(qqMonitor);
    qqNotification?.close();
    closeAllSseStreams();
    void shutdownManagedProcesses().catch((error) => log(`进程清理失败：${error.message || error}`)).finally(() => app.exit(0));
  });
  app.on('window-all-closed', () => app.quit());
  void boot().catch((error) => {
    log(`Desktop 启动失败：${error?.stack || error}`);
    app.quit();
  });
}
