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
    const project = {id: 'test', name: '测试项目', source:{readable:true}, path: '/test', pages, artifacts: [], analysis: {design_brief:'共享方向', scope: 'full', plan_id: 'plan', image_plan: pages.map(p => ({title: p.title, page_ids: [p.id]}))}};
    const run = {run_id: 'run', plan_id: 'plan', status: 'failed', total: 7, current: 2, errors: {'1': '超时'}, completed: {'0': 'a0'}};
    const artifacts = pages.map((p, i) => ({id: `a${i}`, page_id: p.id, filename: `a${i}.png`, prompt: '', created_at: '2026-01-01'}));
    const doneRun = {...run, status: 'done', current: run.total, errors: {}, completed: Object.fromEntries(artifacts.map((a, i) => [i, a.id]))};
    let details = 0, status = 0, active = false;
    const writes = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('frontloom-last-project', 'test'));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const file = url.pathname;
      if (route.request().method() !== 'GET') writes.push(file);
      if (file === '/' || file.startsWith('/static/')) return route.fulfill({path: path.join(__dirname, '../frontloom/static', file === '/' ? 'index.html' : file.slice(8))});
      if (file === '/api/config') return route.fulfill({json:{ai_configured:true,image_configured:true}});
      if (file === '/api/projects') return route.fulfill({json: [project]});
      if (file.endsWith('/image-plan/status')) { status++; return route.fulfill({json: doneRun}); }
      if (file === '/api/projects/test') {
        details++;
        if (active && details === 2) return route.fulfill({status: 503, json: {}});
        const planRun = !active ? run : details === 1 ? {...run, status: 'generating', errors: {}} : doneRun;
        return route.fulfill({json: {...project, artifacts: planRun.status === 'done' ? artifacts : artifacts.slice(0, 1), plan_run: planRun}});
      }
      return route.fulfill({json: {}});
    });
    const base = 'http://frontloom.test/'; // 所有请求均由上述路由拦截。
    await page.goto(base + '#briefs');
    for (const hash of ['batchDesign', 'design-review', 'design', 'canvasViewport', 'designPageReview', 'designPanel', 'orphanDesignArchive']) {
      if (hash === 'batchDesign') {
        await page.locator('#confirmInventoryScope').click();
        await page.waitForURL('**/#spec');
        await page.locator('#briefsContinue').click();
        await page.goto(base + '#batchDesign');
      }
      else if (hash === 'design-review') await page.locator('#designNextLink').click();
      else await page.goto(base + '#' + hash);
      await page.reload();
      await page.waitForFunction(() => document.body.dataset.projectConnected === 'true');
      assert.equal(new URL(page.url()).hash, '#' + hash);
      assert.match(await page.locator('#generationProgressText').textContent(), /超时 · 已完成 1\/7/);
      assert.match(await page.locator('#designTotals [data-state=failed]').innerText(), /1/);
      if (hash === 'batchDesign') {
        const retry = page.locator('#batchDesign');
        assert.ok(await retry.evaluate(el => el.closest('details').open), `${hash} 刷新后应展开批量区`);
        assert.ok(await retry.isVisible());
        assert.equal(await page.evaluate(() => document.activeElement.id), 'batchDesign');
      }
      if (hash === 'design-review') assert.equal(await page.locator('#reviewVersions :checked').inputValue(), 'a0');
    }
    active = true; details = 0;
    await page.reload();
    await page.waitForFunction(() => !document.querySelector('#planQueryNow').hidden);
    assert.match(await page.locator('#generationProgressText').textContent(), /尚未载入/);
    await page.waitForTimeout(3100);
    assert.deepEqual([status, details], [1, 2]);
    await page.locator('#designNav').click();
    await page.locator('#planQueryNow').click();
    await page.waitForFunction(() => project.artifacts.length === 7 && document.querySelector('#planQueryNow').hidden);
    assert.match(await page.locator('#designDraftCoverage').textContent(), /7\/7/);
    assert.deepEqual([status, details], [1, 3]);

    // 任务完成且第一张已确认时，刷新应保留审阅入口，选中第二张待审稿。
    artifacts[0].approved = true;
    await page.locator('#designNextLink').click();
    await page.reload();
    await page.waitForFunction(() => document.body.dataset.projectConnected === 'true');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'versionReviewTitle');
    assert.equal(await page.locator('#reviewVersions :checked').inputValue(), 'a1');
    assert.equal(await page.locator('#batchDesign').evaluate(el => el.closest('details').open), false);
    assert.deepEqual(writes, ['/api/projects/test/inventory-scope']);
    assert.deepEqual(errors, []);
    console.log('PASS: design recovery, retries, review selection, and read-only behavior');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
