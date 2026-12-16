// 由 test_repo_legacy.py 启动，使用独立的本地服务和真实盘点结果。
const {chromium} = require('playwright');
const assert = require('node:assert/strict');

const historyProject = JSON.parse(process.argv[3]);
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
      await tally(7).catch(async error => {console.error(errors, (await page.innerText('body')).slice(0,500)); throw error;});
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
    const basePages = historyProject.pages.filter(p => !['dialog','state'].includes(p.category)).slice(0,7)
      .map((p,index) => ({...p, selected:true, category:index === 0 ? undefined : 'page'}));
    const conflict = {...historyProject, analysis:{scope:'full',inventory_confirmed:true,scope_version:'fixture'},
      inventory_history_resolved:false, pages:basePages,
      inventory_reviews:[{id:'ambiguous-home',candidate:{title:'工作台首页',path:'/'},matches:['old-root','legacy-home'],reason:'存在两份同路径历史档案'}]};
    conflict.pages.push(...Array.from({length:10},(_,n)=>({id:`dialog-${n}`,category:'dialog',title:`弹窗${n}`,path:`/#dialog${n}`,parent_path:'/#inventory',selected:false})),
      ...Array.from({length:11},(_,n)=>({id:`state-${n}`,category:'state',title:`状态${n}`,path:`/#state${n}`,parent_path:'/#inventory',selected:false})));
    for (const [width, height] of [[375, 812], [1440, 900]]) {
      await page.setViewportSize({width, height});
      await page.goto(process.argv[2] + '/#inventory');
      await page.evaluate(data => { openProject(data); document.querySelector('#inventoryCategories button[data-category="page"]')?.click(); }, conflict);
      await page.waitForFunction(() => document.body.dataset.projectConnected === 'true');
      await page.locator('#pageList .inventory-type:visible').first().waitFor();
      await page.evaluate(() => window.scrollTo(0,0));
      await page.evaluate(() => document.fonts.ready);
      const board = await page.innerText('#pagesPanel');
      assert.doesNotMatch(board, /上次结果|重新盘点后将/);
      assert.match(board, /独立页面已选 7\/7/);
      assert.match(board, /取消全选独立页面/);
      assert.match(board, /弹窗已选 0\/10/);
      assert.match(board, /状态已选 0\/11/);
      assert.match(await page.innerText('.pending-reviews'), /待核对 1/);
      const row = page.locator('#pageList .inventory-type:visible').first();
      const footer = await page.locator('.inventory-handoff').boundingBox();
      assert(await row.locator('.workspace-disclosure').isVisible());
      if (process.env.LAYOUT_OUT) await page.screenshot({path:`${process.env.LAYOUT_OUT}/history-${width}.png`});
      const box = await row.locator('.workspace-disclosure').boundingBox();
      assert(box.y + box.height < footer.y && footer.y <= height);
      if (width === 375) assert(box.height >= 44);
      for (const category of ['dialog','state']) {
        await page.click(`#inventoryCategories button[data-category=${category}]`);
        await page.locator(`#pageList .inventory-type[data-category=${category}]`).first().scrollIntoViewIfNeeded();
        const childRow = page.locator(`#pageList .inventory-type[data-category=${category}]`).first();
        await childRow.locator('.workspace-disclosure').click();
        assert.match(await childRow.innerText(), /\/#\w+/);
        await childRow.locator('.workspace-disclosure').click();
        assert.doesNotMatch(await childRow.innerText(), /#\w+/);
      }
    }
    assert.deepEqual(errors, []);
    console.log('重扫后的历史副本：两种视口分类与首项按钮几何检查通过');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
