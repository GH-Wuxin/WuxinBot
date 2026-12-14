import assert from 'node:assert/strict';

export async function verifyLiveConsole(page, db) {
  const groups = [
    { groupId: '101', name: '甲群' },
    { groupId: '102', name: '乙群' },
  ];
  const oneBot = { connected: true, accountOnline: true, transportConnected: true, heartbeatGood: true };
  const jobs = ['a', 'b'].map((id) => ({
    id,
    groupId: '101',
    nickname: '成员' + id,
    stage: '生成中',
    elapsedMs: 61000,
  }));
  const counts = new Map(),
    posts = [];
  const reads = (path) => counts.get(path) || 0;
  const health = '/api/health';
  const queue = '/api/reply-processes';

  // The same health subscriber runs in the Desktop avatar and the main panel.
  await page.addInitScript(() => {
    window.desktop = { qq: { status: async () => ({ phase: 'loggedIn' }), onOpen: () => () => {} } };
  });
  await page.route('**/api/**', (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const reply = (json, status = 200) => route.fulfill({ json, status });
    if (request.method() !== 'GET') {
      posts.push([request.method(), pathname]);
      if (pathname === queue + '/a/abort') {
        jobs.shift();
        return reply({ ok: true });
      }
      if (pathname === queue + '/b/abort') {
        jobs.pop();
        return reply({ error: '这一轮已经结束了' }, 404);
      }
      return reply({ error: 'unexpected write' }, 400);
    }
    counts.set(pathname, reads(pathname) + 1);
    if (pathname === health) return reply({ ok: true, onebot: oneBot, llm: {} });
    if (pathname === queue) return reply({ processes: jobs });
    if (pathname === '/api/state/revision') return reply({ revision: 'fixture' });
    if (pathname === '/api/state') return reply({ db: { ...db, groups }, oneBot, revision: 'fixture' });
    if (pathname === '/api/pippi/overview') {
      if (searchParams.get('groupId') === '102') return reply({ error: '乙群暂时不可用' }, 500);
      return reply({ selected: { experiences: [] }, self: { localFocus: ['仅甲群可见'], focus: [] } });
    }
    return reply({ items: [], total: 0 });
  });

  await page.clock.install({ time: new Date('2026-01-02T01:00:00Z') });
  await page.clock.pauseAt(new Date('2026-01-02T01:01:00Z'));
  const loaded = page.waitForResponse((response) => new URL(response.url()).pathname === health);
  await page.reload();
  await page.locator('.hero').waitFor();
  await page.clock.runFor(50);
  await loaded;
  const rows = page.locator('.reply-job');
  await rows.nth(1).waitFor();
  assert.match(await rows.first().innerText(), /甲群/);
  assert.match(await rows.first().innerText(), /1 分 1 秒/);
  const full = page.getByRole('button', { name: '完整功能', exact: true });
  await full.click();
  await page.locator('#view[data-view=overview]').waitFor();
  await page.clock.runFor(100);
  assert.equal(reads(health), 1, 'the overview and avatar must share the health response');
  const refreshed = page.waitForResponse((response) => new URL(response.url()).pathname === health);
  await page.clock.runFor(5000);
  await refreshed;
  assert.equal(reads(health), 2, 'full overview uses one 5s poll');
  const visibility = (hidden) =>
    page.evaluate((value) => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  await visibility(true);
  const before = reads(queue);
  await page.clock.runFor(11000);
  assert.equal(reads(health), 2);
  assert.equal(reads(queue), before);
  await visibility(false);
  await rows.first().getByRole('button').click();
  await page.getByText('成员a', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 1);
  await page.locator('[data-nav=agent]').click();
  await page.locator('.cols.agent').waitFor();
  assert.match(await rows.innerText(), /成员b/);
  await full.click();
  await page.locator('#view[data-view=agent]').waitFor();
  await rows.getByRole('button').click();
  await page.locator('.reply-queue [role=alert]').filter({ hasText: '这一轮已经结束了' }).waitFor();
  await rows.waitFor({ state: 'detached' });
  await page.locator('.reply-queue').getByText('关闭').click();
  assert.equal(await page.locator('.reply-queue').count(), 0);
  assert.deepEqual(posts, [
    ['POST', queue + '/a/abort'],
    ['POST', queue + '/b/abort'],
  ]);
  console.log('PASS shared health polls, hidden queue, per-reply abort and completion race in both views');

  await page.locator('[data-nav=pippi]').click();
  const previous = page.getByText('仅甲群可见');
  await previous.waitFor();
  await page.getByLabel('查看群聊', { exact: true }).selectOption('102');
  await page.getByRole('alert').filter({ hasText: '乙群暂时不可用' }).waitFor();
  assert.equal(await previous.count(), 0);
  console.log('PASS room switch does not show the prior room when the new query fails');
}
