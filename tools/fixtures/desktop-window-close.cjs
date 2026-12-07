const { app, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const log = path.join(process.env.WUXIN_DESKTOP_DATA_DIR, 'close-events.log');
const record = (event) => fs.appendFileSync(log, event + '\n');
function fail(error) {
  record(error.stack || String(error));
  console.error(error);
  app.exit(1);
}

// Electron can display a main-process exception and still exit with code zero.
dialog.showErrorBox = (title, message) => fail(new Error(title + '\n' + message));
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => record('windows closed'));
app.on('quit', () => record('quit'));
app.once('browser-window-created', (_, window) => {
  // Keep a log subscription open until the real window is torn down.
  globalThis.fetch = (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      record('stream closed');
      reject(signal.reason);
    }, { once: true });
    setImmediate(() => window.close());
  });
  window.webContents.once('did-finish-load', () => {
    void window.webContents.executeJavaScript(`
      (async () => {
        const { id } = await window.desktop.api.sseOpen({ url: 'http://127.0.0.1:8787/api/request-traces/stream' });
        window.desktop.api.onSseEvent(id, () => {});
      })()
    `).catch(fail);
  });
});
void import('../../desktop/main.mjs').catch(fail);
