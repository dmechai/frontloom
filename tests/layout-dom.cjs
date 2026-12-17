// 独立合成样本，不访问应用、业务数据或模型，不重放缺失的整页候选。
const assert = require('node:assert/strict');
const {chromium} = require('playwright');

(async () => {
  const browser = await chromium.launch({headless:true,
    executablePath:process.env.CHROME_BIN || '/usr/bin/google-chrome',
    args:['--disable-background-networking', ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])]});
  const errors = [];
  try {
    for (const width of [1440, 1024, 375]) {
      const page = await browser.newPage({viewport:{width,height:900}});
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', msg => {if (msg.type() === 'error') errors.push(msg.text());});
      await page.route('**/*', route => {errors.push('意外网络请求');return route.abort();});
      await page.setContent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        *{box-sizing:border-box}body{margin:0;padding:16px}
        #project{width:100%;min-width:0}.entry-options{display:flex;flex-wrap:wrap;gap:12px}
        button{min-height:44px;max-width:100%;padding:8px 16px}
      </style></head><body><section id="project"><h1>项目接入</h1><div class="entry-options">
      <button id="sourceStart">接入源码</button><button id="scratchStart">从零设计</button>
      <span class="setup-entry-caption setup-source-caption">从服务器接入已有项目</span>
      <span class="setup-entry-caption setup-scratch-caption">无需源码，创建全新设计</span>
      </div></section><section id="other"><p>另一个页面的关键内容</p></section></body></html>`);
      const selector = '#project .entry-options > .setup-entry-caption';
      assert.deepEqual(await page.locator(selector).evaluateAll(nodes => nodes.map(n => n.tagName)), ['SPAN','SPAN']);
      for (const home of [true, false]) {
        await page.evaluate(home => document.body.toggleAttribute('data-workspace-home', home), home);
        const style = await page.addStyleTag({content:selector + '{display:none}'});
        assert.equal(await page.locator(selector).first().isVisible(), false);
        assert.equal(await page.locator(selector).last().isVisible(), false);
        assert.equal(await page.locator('#project').isVisible(), true);
        assert.equal(await page.locator('#other').isVisible(), true);
        for (const id of ['sourceStart', 'scratchStart']) {
          const control = page.locator('#' + id);
          assert(await control.isVisible());
          const box = await control.boundingBox();
          assert(box.height >= 44 && box.y + box.height <= 900);
          await control.click();
        }
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
        await style.evaluate(el => el.remove());
      }
      // 同名类放到真实容器上时确实会隐藏整个操作区。
      await page.locator('.entry-options').evaluate(el => el.classList.add('setup-entry-caption'));
      await page.addStyleTag({content:'#project > .setup-entry-caption{display:none}'});
      assert.equal(await page.locator('#sourceStart').isVisible(), false);
      await page.close();
      console.log(`独立说明节点及真实容器样本通过，视口 ${width}`);
    }
    assert.deepEqual(errors, []);
  } finally {await browser.close();}
})().catch(error => {console.error(error);process.exitCode = 1;});
