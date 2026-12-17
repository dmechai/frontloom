// 独立合成样本，不访问应用、业务数据或模型，不重放缺失的整页候选。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');

const workspace = fs.readFileSync(path.join(__dirname, '../frontloom/static/workspace.js'), 'utf8');
const handlersStart = workspace.indexOf('function resetScratchForm');
const handlersEnd = workspace.indexOf("$('scratchFile').addEventListener", handlersStart);
assert(handlersStart >= 0 && handlersEnd > handlersStart, 'workspace interaction handlers must be present');
const interactionHandlers = workspace.slice(handlersStart, handlersEnd);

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
      <button id="sourceStart" aria-pressed="true">接入源码</button><button id="scratchStart" aria-expanded="false">从零设计</button>
      <span class="setup-entry-caption setup-source-caption">从服务器接入已有项目</span>
      <span class="setup-entry-caption setup-scratch-caption">无需源码，创建全新设计</span>
      </div><input id="projectPath"><form id="scratchDesignForm" hidden><input id="scratchTitle"><input id="scratchPurpose"><input id="scratchFile" type="file"><button id="scratchCreate" type="button">创建</button><button id="scratchInspectUpload" type="button">检查</button></form></section>
      <section id="other"><p>另一个页面的关键内容</p></section></body></html>`);
      await page.evaluate(source => {
        const get = id => document.getElementById(id);
        new Function('$', 'window', source)(get, window);
      }, interactionHandlers);
      const selector = '#project .entry-options > .setup-entry-caption';
      assert.deepEqual(await page.locator(selector).evaluateAll(nodes => nodes.map(n => n.tagName)), ['SPAN','SPAN']);
      for (const home of [true, false]) {
        await page.evaluate(home => document.body.toggleAttribute('data-workspace-home', home), home);
        const style = await page.addStyleTag({content:'body[data-workspace-home] #project .entry-options > .setup-source-caption{display:none}'});
        assert.equal(await page.locator('.setup-source-caption').isVisible(), !home);
        assert.equal(await page.locator('.setup-scratch-caption').isVisible(), true);
        assert.equal(await page.locator('#project').isVisible(), true);
        assert.equal(await page.locator('#other').isVisible(), true);
        const source = page.locator('#sourceStart');
        const scratch = page.locator('#scratchStart');
        assert(await source.isVisible());
        assert(await scratch.isVisible());
        for (const control of [source, scratch]) {
          const box = await control.boundingBox();
          assert(box.height >= 44 && box.y + box.height <= 900);
        }
        await scratch.click();
        assert.equal(await page.locator('#scratchDesignForm').isVisible(), true);
        assert.equal(await scratch.getAttribute('aria-expanded'), 'true');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'scratchTitle');
        await source.click();
        assert.equal(await page.locator('#scratchDesignForm').isVisible(), false);
        assert.equal(await source.getAttribute('aria-pressed'), 'true');
        assert.equal(await scratch.getAttribute('aria-expanded'), 'false');
        assert.equal(await page.evaluate(() => document.activeElement.id), 'projectPath');
        await scratch.click();
        assert.equal(await page.locator('#scratchDesignForm').isVisible(), true);
        assert.equal(await page.evaluate(() => document.activeElement.id), 'scratchTitle');
        assert.equal(await page.locator('#project').isVisible(), true);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth));
        await style.evaluate(el => el.remove());
        await source.click();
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
