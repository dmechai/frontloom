// CHROME_BIN=/usr/bin/google-chrome node tests/inventory-scope.cjs
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const firstScreen = require('./first-screen.cjs');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
  try {
    const project = {
      id: 'scan', name: '源码盘点', path: '/source', source: {readable: true, indexed_files: 7},
      analysis: {scope: 'full', on_demand: true, inventory_confirmed: false},
      inventory_job: {status: 'ready'}, inventory_gaps: [], artifacts: [],
      pages: Array.from({length: 7}, (_, i) => ({id: `p${i}`, title: `页面 ${i + 1}`, path: `/page-${i}`,
        confidence: 'discovered', discovery: 'static', analysis_status: 'pending', selected: false})),
    };
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('response', response => { if (response.status() >= 400) errors.push(response.url()); });
    await page.addInitScript(() => { if (location.hostname === 'frontloom.test') localStorage.setItem('frontloom-last-project', 'scan'); });
    await page.route('**/*', route => {
      const request = route.request();
      const file = new URL(request.url()).pathname;
      if (file === '/' || file.startsWith('/static/')) {
        return route.fulfill({path: path.join(__dirname, '../frontloom/static', file === '/' ? 'index.html' : file.slice(8))});
      }
      if (file === '/api/config') return route.fulfill({json: {ai_configured: true}});
      if (file === '/api/projects') return route.fulfill({json: [project]});
      if (file === '/api/projects/scan') return route.fulfill({json: project});
      if (file === '/api/projects/scan/page-selection' && request.method() === 'POST') {
        const {page_ids, selected} = request.postDataJSON();
        assert.deepEqual(page_ids, project.pages.map(p => p.id));
        return route.fulfill({json: {page_ids, selected}});
      }
      if (file === '/api/projects/scan/inventory-scope' && request.method() === 'POST') {
        const {selected_page_ids} = request.postDataJSON();
        assert.deepEqual(selected_page_ids, project.pages.map(p => p.id));
        return route.fulfill({json: {selected_page_ids, scope_version: 1}});
      }
      if (file === '/css2') return route.fulfill({contentType: 'text/css', body: ''});
      if (file === '/api/version' || file === '/api/implementation/scan/eligibility' || file === '/api/implementation/scan/jobs') return route.fulfill({json: {}});
      errors.push(file);
      return route.fulfill({json: {}});
    });
    const mark = page.locator('#inventorySummaryMark');
    const confirm = page.locator('#confirmInventoryScope');
    const help = page.locator('#inventoryHandoffHelp');
    async function open(expected) {
      await page.goto('about:blank');
      await page.goto('http://frontloom.test/#inventory');
      await page.waitForFunction(() => document.body.dataset.projectConnected === 'true');
      assert.equal(await mark.innerText(), expected);
    }
    async function checkLayout(state) {
      for (const [width, height] of [[1280,800],[1366,768],[1440,900],[1920,1080],[375,812]]) {
        await page.setViewportSize({width, height});
        const fits = await page.evaluate(() => ['html', '#inventorySummaryPanel', '.inventory-summary-part', '#inventoryCategories', '.inventory-handoff-actions'].every(selector => {
          const element = document.querySelector(selector);
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth;
        }));
        assert(fits, `${state} ${width} 横向溢出`);
        await firstScreen(page, 'confirmInventoryScope');
        await firstScreen(page, 'selectAllPageTypes');
        if (process.env.SCREENSHOT_DIR) await page.screenshot({path: path.join(process.env.SCREENSHOT_DIR, `${state}-${width}.png`), fullPage: true});
      }
    }
    await open('待选范围');
    assert.equal(await mark.getAttribute('data-state'), 'neutral');
    assert.match(await page.innerText('#inventoryCategories'), /上次盘点结果/);
    assert.equal(await page.locator('#inventoryCategories button').first().innerText(), '上次结果已选 0/7');
    assert.equal(await page.locator('#selectAllPageTypes').innerText(), '全选上次结果（7）');
    assert.match(await help.innerText(), /请先勾选页面/);
    assert(await confirm.isDisabled());
    await checkLayout('待选');
    await page.click('#selectAllPageTypes');
    await page.waitForSelector('#confirmInventoryScope:enabled');
    await checkLayout('已选');
    await confirm.click({trial: true});
    assert.equal(await page.locator('#pageList input:checked').count(), 7);
    await page.click('#selectAllPageTypes');
    await page.waitForFunction(() => document.querySelector('#inventoryHandoffHelp').innerText.includes('请先勾选'));
    assert(await confirm.isDisabled());
    for (const [width, height] of [[1440,900],[1280,800],[375,812]]) {
      await page.setViewportSize({width, height});
      await open('待选范围');
      await firstScreen(page, 'selectAllPageTypes');
      await page.click('#selectAllPageTypes');
      await page.waitForSelector('#confirmInventoryScope:enabled');
      await firstScreen(page, 'confirmInventoryScope');
      await confirm.click();
      await page.waitForSelector('#specHeading');
    }
    project.inventory_gaps = [{kind: 'summary', detail: '缺少源码：' + 'file'.repeat(40)}];
    project.inventory_incomplete_candidates = [{title: '详情页', path: '/detail/' + 'file'.repeat(40)}];
    await open('结果需核对');
    assert.equal(await mark.getAttribute('data-state'), 'attention');
    // 旧记录没有原因时不能编造失败原因；有后端白话提示时显示具体原因。
    assert.match(await page.locator('#inventoryIncompleteCandidates').innerText(), /详情页.*暂时无法确认具体原因/);
    project.inventory_incomplete_candidates[0].user_message = '已读取的源码不完整，请重试。';
    await open('结果需核对');
    const gaps = await page.locator('#inventoryIncompleteCandidates').innerText();
    assert.match(gaps, /详情页.*不完整/);
    assert.match(gaps, /部分摘要生成失败/);
    assert(!gaps.includes(project.inventory_gaps[0].detail));
    await checkLayout('缺口');
    project.inventory_gaps = [];
    project.inventory_incomplete_candidates = [];
    project.pages[0].analysis_status = 'failed';
    await open('结果需核对');
    assert.match(await page.locator('#inventoryIncompleteCandidates').innerText(), /页面 1.*暂时无法确认具体原因/);
    project.pages[0].retry_user_message = '源码分析失败，请重试。';
    await open('结果需核对');
    assert.match(await page.locator('#inventoryIncompleteCandidates').innerText(), /源码分析失败/);
    project.pages = [];
    await open('无可用候选');
    await firstScreen(page, 'analyzeBtn');
    assert(await confirm.isDisabled());
    assert.deepEqual(errors, []);
    console.log('通过：待选范围、选择与取消、读取缺口、部分失败、空候选及五种视口');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
