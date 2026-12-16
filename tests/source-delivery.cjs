// 在空白隔离服务上运行，设置 FRONTLOOM_TEST_URL 和 CHROME_BIN。
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const base = process.env.FRONTLOOM_TEST_URL;
assert(base);
(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    for (const upload of [false, true]) {
      const page = await browser.newPage({viewport:upload ? {width:1440,height:960} : {width:375,height:812}});
      page.setDefaultTimeout(3500);
      const errors = [];
      page.on('pageerror', error => errors.push(error.stack));
      let prompts = 0;
      page.on('request', request => {
        if (request.url().endsWith('/prompt')) prompts++;
        if (/\/api\/(implementation|analyze)/.test(request.url())) errors.push(request.url());
      });
      async function check() {
        const size = await page.evaluate(() => [location.hash, document.querySelector('header').offsetHeight,document.documentElement.scrollWidth]);
        console.log(size);
        if (!upload) assert(size[1] <= 120);
        assert(size[2] <= page.viewportSize().width);
        assert.deepEqual(errors, []);
      }
      try {
        await page.goto(base + '/#setup');
        await page.click('#scratchStart');
        if (upload) {
          await page.click('details:has(#scratchFile) > summary');
          await page.setInputFiles('#scratchFile',{name:'account.html',mimeType:'text/html',buffer:Buffer.from('<title>账户</title><main>查看账户余额</main>')});
          await page.click('#scratchInspectUpload');
          await page.waitForFunction(() => !document.querySelector('#scratchFile').files.length);
          assert(await page.inputValue('#scratchTitle'));
        } else await page.fill('#scratchTitle','预约页面');
        await page.fill('#scratchPurpose','选择并提交预约时间');
        await page.click('#scratchCreate');
        await page.waitForURL('**/#spec');
        await check();
        assert.equal(await page.evaluate(() => projectSourceState({...project,source:{readable:true,indexed_files:1}})), 'scratch');
        if (!upload) {
          await page.goto(base + '/#setup');
          assert.equal(await page.inputValue('#scratchTitle'), '');
          assert.equal(await page.inputValue('#scratchPurpose'), '');
          assert.equal(await page.textContent('#scratchFeedback'), '');
          assert.equal(await page.textContent('#scratchUploadFeedback'), '');
          assert.equal(await page.locator('#scratchDesignForm').isHidden(), true);
          assert(await page.isVisible('#sourceStart'));
          await page.click('#scratchStart');
          await page.click('details:has(#scratchFile) > summary');
          await page.setInputFiles('#scratchFile', {name:'new-account.html', mimeType:'text/html', buffer:Buffer.from('<title>新上传账户</title><main>查看账户余额</main>')});
          await page.click('#scratchInspectUpload');
          await page.waitForFunction(() => !document.querySelector('#scratchFile').files.length);
          assert.equal(await page.inputValue('#scratchTitle'), '新上传账户');
          assert.notEqual(await page.inputValue('#scratchPurpose'), '选择并提交预约时间');
          assert.match(await page.textContent('#scratchUploadFeedback'), /已提取页面线索/);
          await page.goto(base + '/#spec');
        }
        await page.click('#briefsEditMode');
        await page.fill('#sharedDesignBrief','统一使用绿色高对比按钮');
        await page.click('#saveSharedDesignBrief');
        await page.waitForFunction(() => document.querySelector('#briefsSharedEdit').classList.contains('hidden'));
        await page.fill('#briefsMarkdown','展示时间列表与确认按钮');
        await page.click('[data-brief-control^="save:"]');
        await page.click('#briefsContinue');
        await check();
        const buffer = await page.screenshot();
        await page.setInputFiles('#importDesign',{name:'draft.png',mimeType:'image/png',buffer});
        await page.waitForFunction(() => project.artifacts.length);
        assert.equal(prompts, 0);
        assert(await page.evaluate(() => project.artifacts[0].has_prompt && !project.artifacts[0].prompt));
        if (upload) await page.route('**/prompt', route => route.fulfill({json:{prompt:''}}));
        const viewPrompt = page.getByText('查看生成说明', {exact:true}).first();
        await page.click('#canvasFit');
        await viewPrompt.click();
        await page.getByText(upload ? /生成说明已缺失/ : /Render a production-quality/).first().waitFor();
        assert.equal(prompts, 1);
        await page.click('#interactionAccept');
        await page.click('#designNextLink');
        await page.click('#reviewApprove');
        await page.click('#interactionAccept');
        await page.waitForSelector('#reviewPrepare');
        await check();
        assert.match(await page.innerText('#reviewPrepare'),/导出设计资料包/);
        const [download] = await Promise.all([page.waitForEvent('download'),page.click('#reviewPrepare')]);
        assert.equal(fs.readFileSync(await download.path()).subarray(0,2).toString(),'PK');
        assert(!await page.isVisible('#planGenerate'));
        await check();
        await page.reload();
        await page.waitForSelector('#exportBtn:enabled');
        await check();
        await page.click('#inventoryNav');
        await page.click('#rangeAddPage');
        await page.fill('#pageTitle','详情页');
        await page.fill('#pagePurpose','查看详情');
        await page.click('#addPageForm .primary');
        await page.waitForFunction(() => project.pages.length === 2);
        await check();
        assert(!await page.isVisible('#analyzeBtn'));
        await page.click('#confirmInventoryScope');
        await page.waitForURL('**/#spec');
        await page.goto(base + '/#implementation');
        await page.waitForSelector('#exportBtn:enabled');
        assert.match(await page.innerText('#implementationExportHelp'), /详情页/);
        await check();
      } catch(error) {
        console.error(errors, (await page.innerText('body')).slice(0,900));
        throw error;
      } finally { await page.close(); }
    }
    // 同一任务在不同标签页使用同一个服务端起点，切换项目立即清空旧读数。
    const context = await browser.newContext();
    const start = Date.now() / 1000;
    const jobs = {a: {status:'running', candidate_count:0, progress:{started_at:start-90}},
                  b: {status:'running', candidate_count:0, progress:{started_at:start-10}}};
    await context.route('**/api/analyze/jobs/*', route => route.fulfill({json:jobs[route.request().url().split('/').pop()]}));
    await context.route('**/api/implementation/**', route => route.fulfill({status:404,json:{}}));
    const tabs = await Promise.all(['a','a','b'].map(async id => {
      const tab = await context.newPage();
      await tab.goto(base + '/#inventory');
      await tab.evaluate(({id,job}) => openProject({id,name:id,path:'/'+id,source:{readable:true},pages:[],artifacts:[],analysis:{},inventory_job:job}), {id,job:jobs[id]});
      await tab.waitForFunction(() => /\d/.test(document.querySelector('#briefsElapsed').textContent));
      return tab;
    }));
    const times = await Promise.all(tabs.map(async tab => Number((await tab.innerText('#briefsElapsed')).match(/\d+/)[0])));
    console.log(times);
    assert(times[0]>=90 && Math.abs(times[0]-times[1])<=2 && times[0]-times[2]>=77);
    await tabs[0].evaluate(() => openProject({id:'c',name:'手填',source_mode:'scratch',pages:[],artifacts:[],analysis:{}}));
    await tabs[0].waitForTimeout(1200);
    assert.equal(await tabs[0].textContent('#briefsElapsed'),'');
  } finally { await browser.close(); }
})();
