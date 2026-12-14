// 运行方式：CHROME_BIN=/usr/bin/google-chrome NODE_PATH=/root/code/frontloom/node_modules node tests/design-handoff.cjs。
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
  const errors = [];
  try {
    const project = {
      id: 'handoff', name: '设计交接回归', path: '/source',
      source: {readable: true, indexed_files: 7}, writable: false,
      pages: Array.from({length: 7}, (_, index) => ({
        id: `page-${index}`, title: `页面${index + 1}`, path: `/#page-${index + 1}`,
        selected: true, document: '# 已保存简报', analysis_status: 'pending',
      })),
      artifacts: [],
      analysis: {scope: 'full', on_demand: true, inventory_confirmed: true, design_brief: '已保存共享方向'},
      inventory_job: {status: 'running', scope: 'selected'},
    };
    const page = await browser.newPage({viewport: {width: 1440, height: 900}});
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => localStorage.setItem('frontloom-last-project', 'handoff'));
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      const file = url.pathname;
      if (file === '/' || file.startsWith('/static/')) {
        return route.fulfill({path: path.join(__dirname, '../frontloom/static', file === '/' ? 'index.html' : file.slice(8))});
      }
      if (file === '/api/config') return route.fulfill({json: {ai_configured: true, image_configured: true}});
      if (file === '/api/projects') return route.fulfill({json: [project]});
      if (file === '/api/projects/handoff') return route.fulfill({json: project});
      if (file === '/api/analyze/jobs/handoff') return route.fulfill({json: {status: 'running', scope: 'selected'}});
      return route.fulfill({json: {}});
    });
    await page.goto('http://frontloom.test/#spec');
    await page.waitForFunction(() => document.body.dataset.projectConnected === 'true');
    const continueButton = page.locator('#briefsContinue');
    assert.equal(await continueButton.isDisabled(), false, '已保存材料不应被后台源码核查锁死');
    assert.match(await page.locator('#briefsNextHelp').textContent(), /已保存版本/);
    await continueButton.click();
    await page.waitForTimeout(100);
    assert.equal(new URL(page.url()).hash, '#design');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.setViewportSize({width: 375, height: 812});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    assert.deepEqual(errors, []);
    console.log('PASS: saved handoff is not blocked by source verification; both viewports fit');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
