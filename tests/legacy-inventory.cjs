// 由 test_repo_legacy.py 启动，使用独立的本地服务和真实盘点结果。
const {chromium} = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('response', response => { if (response.status() >= 400) errors.push(response.url()); });
    await page.addInitScript(() => localStorage.setItem('frontloom-last-project', 'legacy-nine'));
    const endpoint = '/api/projects/legacy-nine';
    const result = await page.request.post(process.argv[2] + endpoint + '/candidates');
    assert(result.ok());
    const data = await result.json();
    assert.equal(data.archived_pages.length, 2);
    assert(data.archived_pages.every(p => p.selected === false));
    const ids = data.pages.filter(p=>p.category==='page').map(p => p.id).sort();
    assert.deepEqual(ids, ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    // 不给真实源码目录开放写权限，接入时直接返回只读盘点结果。
    await page.route('**' + endpoint, route => route.fulfill({json: data}));
    for (const [width, height] of [[1440, 900], [375, 812]]) {
      await page.setViewportSize({width, height});
      // 第二轮兼测旧响应把已归档行混入候选且错误勾选的情形。
      if (width === 375) await page.route('**' + endpoint, async route => {
        const project = structuredClone(data);
        project.pages.push(...project.archived_pages.map(p => ({...p, selected: true})));
        await route.fulfill({json: project});
      });
      await page.goto(process.argv[2] + '/#inventory');
      const tally = n => page.waitForFunction(n => document.querySelector('#scopeTally').textContent === `合计已选 ${n} 项`, n);
      await tally(7);
      assert.match(await page.innerText('#inventoryCategories'), /独立页面已选 7\/7/);
      assert.match(await page.innerText('#inventoryCategories'), /弹窗已选 0\/10/);
      assert.match(await page.innerText('#inventoryCategories'), /状态已选 0\/11/);
      assert.equal(await page.locator('#pageList input:checked').count(), 7);
      assert.equal(await page.locator('#pageList .inventory-type[data-category=page]').count(), 7);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
      for (const selected of [false, true]) {
        const button = page.locator('#selectAllPageTypes');
        const response = page.waitForResponse(r => r.url().endsWith(endpoint + '/page-selection'));
        await button.click();
        const payload = (await response).request().postDataJSON();
        assert.deepEqual(payload.page_ids.sort(), ids);
        assert.equal(payload.selected, selected);
        await tally(selected ? 7 : 0);
        assert.match(await page.innerText('#inventoryCategories'), selected ? /独立页面已选 7\/7/ : /独立页面已选 0\/7/);
        if (!selected) assert.equal(await button.innerText(), '全选独立页面（7）');
      }
    }
    assert.deepEqual(errors, []);
    console.log('整仓历史 9 条：两种视口全选和提交 7 个独立页面');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
