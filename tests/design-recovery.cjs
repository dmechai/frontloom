// 运行方式：安装 playwright 后执行 node tests/design-recovery.cjs。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const pages = Array.from({length: 7}, (_, i) => ({id: `p${i}`, title: `页面${i}`, selected: true, document: '设计说明'}));
    const project = {id: 'test', name: '测试项目', path: '/test', pages, artifacts: [], analysis: {scope: 'full', plan_id: 'plan', image_plan: pages.map(p => ({title: p.title, page_ids: [p.id]}))}};
    const run = {run_id: 'run', plan_id: 'plan', status: 'failed', total: 7, current: 2, errors: {'1': '超时'}, completed: {'0': 'a0'}};
    const artifacts = pages.map((p, i) => ({id: `a${i}`, page_id: p.id, filename: `a${i}.png`, prompt: '', created_at: '2026-01-01'}));
    let details = 0, status = 0, active = false;
    const writes = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('frontloom-last-project', 'test'));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const file = url.pathname;
      if (route.request().method() !== 'GET') writes.push(file);
      if (file === '/' || file.startsWith('/static/')) return route.fulfill({path: path.join(__dirname, '../frontloom/static', file === '/' ? 'index.html' : file.slice(8))});
      if (file === '/api/projects') return route.fulfill({json: [project]});
      if (file.endsWith('/image-plan/status')) { status++; return route.fulfill({json: {...run, status: 'done', errors: {}, completed: Object.fromEntries(artifacts.map((a,i) => [i,a.id]))}}); }
      if (file === '/api/projects/test') {
        details++;
        if (active && details === 2) return route.fulfill({status: 503, json: {}});
        return route.fulfill({json: {...project, artifacts: details >= 3 && active ? artifacts : artifacts.slice(0,1), plan_run: {...run, status: !active ? 'failed' : details === 1 ? 'generating' : 'done'}}});
      }
      return route.fulfill({json: {}});
    });
    const base = 'http://127.0.0.1:8795/'; // 所有请求均由上述路由拦截。
    for (const hash of ['batchDesign', 'design-review', 'design', 'canvasViewport', 'designPageReview', 'designPanel', 'orphanDesignArchive']) {
      await page.goto(base + '#' + hash);
      await page.reload();
      await page.waitForFunction(() => document.body.dataset.projectConnected === 'true');
      assert.equal(new URL(page.url()).hash, '#' + hash);
      assert.match(await page.locator('#generationProgressText').textContent(), /超时 · 已完成 1\/7/);
      assert.match(await page.locator('#designTotals [data-state=failed]').innerText(), /1/);
      if (hash === 'batchDesign' || hash === 'design-review') assert.equal(await page.evaluate(() => document.activeElement.id), hash);
      if (hash === 'batchDesign') assert.ok(await page.locator('#batchDesign').isVisible());
    }
    active = true; details = 0;
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#planQueryNow').hidden);
    assert.match(await page.locator('#generationProgressText').textContent(), /尚未载入/);
    await page.waitForTimeout(3100);
    assert.deepEqual([status, details], [1, 2]);
    await page.evaluate(() => { location.hash = 'briefs'; });
    await page.locator('#confirmInventoryScope').click();
    await page.waitForFunction(() => project.artifacts.length === 7 && document.querySelector('#planQueryNow').hidden);
    assert.match(await page.locator('#designDraftCoverage').textContent(), /7\/7/);
    assert.deepEqual([status, details], [1, 3]);
    assert.deepEqual(writes, []);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
