import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { verifyLiveConsole } from './console-live-ui.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const executablePath = [process.env.WUXIN_TEST_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', chromium.executablePath()].find(p => p && fs.existsSync(p));
assert.ok(executablePath, 'Headless Chromium required');
const initial = { settings: { globalPaused: false, effectiveModel: 'deepseek-v4-flash',
  tokenSavingMode: false, memoryUpdateEvery: 30, pippiActivityEnabled: true }, usage: {}, usageStats: {}, groups: [], messages: [], experience: {} };
const bundle = await build({ stdin: { resolveDir: root, loader: 'jsx', contents: `
  import React from 'react'; import {createRoot} from 'react-dom/client';
  import {App} from './src/App.jsx';
  createRoot(document.getElementById('root')).render(<App/>);` }, bundle: true, write: false, outdir: 'out',
  loader: { '.png': 'dataurl' }, define: { 'import.meta.env.DEV': 'false' } });
let fail = false; const patches = [], current = structuredClone(initial);
const server = http.createServer(async (req, res) => {
  const file = bundle.outputFiles.find(f => '/' + path.basename(f.path) === req.url);
  if (file) { res.setHeader('Content-Type', file.path.endsWith('.css') ? 'text/css' : 'text/javascript'); return res.end(file.contents); }
  if (req.url.startsWith('/api/')) {
    let raw = ''; for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/settings') {
      if (fail) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, error: '测试保存失败' })); }
      const patch = JSON.parse(raw); patches.push(patch); Object.assign(current.settings, patch);
      return res.end(JSON.stringify({ ok: true, db: current, revision: String(patches.length) }));
    }
    if (req.url === '/api/state' || req.url === '/api/state/revision') {
      return res.end(JSON.stringify({ ok: true, db: current, revision: String(patches.length),
        oneBot: { connected: true, accountOnline: true } }));
    }
    return res.end(JSON.stringify({ ok: true, llm: {} }));
  }
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.end('<!doctype html><html><meta charset="utf-8"><link rel="stylesheet" href="/stdin.css"><div id="root" style="padding:24px"></div><script src="/stdin.js"></script></html>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true }); const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } }); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort());
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.getByRole('button', { name: '开启节能模式', exact: true }).click();
  await page.getByRole('button', { name: '节能模式：已开启', exact: true }).waitFor();
  assert.deepEqual(patches, [{ tokenSavingMode: true }]);
  assert.equal(current.settings.memoryUpdateEvery, 30); assert.equal(current.settings.pippiActivityEnabled, true);
  assert.ok(await page.getByText(/画像仍会更新/).isVisible());
  fail = true; await page.getByRole('button', { name: '节能模式：已开启', exact: true }).click();
  await page.getByRole('alert').waitFor(); assert.equal(current.settings.tokenSavingMode, true);
  fail = false; await page.getByRole('button', { name: '节能模式：已开启', exact: true }).click();
  await page.getByRole('button', { name: '开启节能模式', exact: true }).waitFor(); assert.equal(current.settings.tokenSavingMode, false);
  assert.equal(await page.getByText(/画像仍会更新/).count(), 0); assert.deepEqual(errors, []);
  console.log('PASS overview saving toggle: immediate save, failure feedback, original preferences retained');

  const button = page.getByRole('button', { name: '全局 LLM', exact: true });
  await page.getByRole('button', { name: '全局 LLM', pressed: true }).waitFor();
  await button.click();
  await page.getByRole('button', { name: '全局 LLM', pressed: false }).waitFor();
  assert.equal(await button.innerText(), 'LLM 关闭');
  assert.deepEqual(patches.at(-1), { llmEnabled: false });
  assert.equal(current.settings.globalPaused, false);
  assert.ok(await page.getByRole('button', { name: '暂停', exact: true }).isVisible());
  assert.ok(await page.getByText('已连接 · deepseek-v4-flash', { exact: true }).isVisible());
  fail = true;
  await button.click();
  await page.getByRole('alert').filter({ hasText: 'LLM 开关保存失败' }).waitFor();
  assert.equal(await button.getAttribute('aria-pressed'), 'false');
  fail = false;
  await button.click();
  await page.getByRole('button', { name: '全局 LLM', pressed: true }).waitFor();
  assert.deepEqual(patches.at(-1), { llmEnabled: true });
  assert.deepEqual(errors, []);
  for (const width of [1360, 1080, 390]) {
    await page.setViewportSize({ width, height: 750 });
    const toggleBox = await button.boundingBox();
    const pauseBox = await page.locator('#pauseBtn').boundingBox();
    assert.ok(toggleBox.x + toggleBox.width <= pauseBox.x && pauseBox.x + pauseBox.width <= width,
      `LLM and pause controls must fit at ${width}px`);
  }
  console.log('PASS global LLM toggle: default on, save and recover, global pause and connection preserved');

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.getByRole('button', { name: '全部功能' }).click();
  assert.equal(await page.locator('[data-open]').count(), 18);
  await page.locator('[data-open="groups"]').click();
  await page.locator('#view[data-view="groups"]').waitFor();
  await page.getByRole('button', { name: '速览', exact: true }).click();
  await page.getByText('群聊列表').waitFor();
  await page.keyboard.press('Control+k');
  await page.locator('dialog input').fill('群画像自动更新');
  await page.keyboard.press('Enter');
  await page.locator('#view[data-view="groups"]').waitFor();
  await page.locator('[data-nav="overview"]').click();
  await page.locator('[data-node="connection"]').click();
  await page.getByRole('dialog', { name: 'OneBot 连接' }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('dialog').waitFor({ state: 'detached' });
  await page.locator('.sidefoot [aria-label="浅色"]').click();
  await page.locator('.wx-app.light').waitFor();
  await page.reload();
  await page.locator('.wx-app.light').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS all-pages directory, quick view, keyboard search, connection dialog and theme persistence');
  await verifyLiveConsole(page, current);
  assert.deepEqual(errors, []);
} finally { await browser?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
