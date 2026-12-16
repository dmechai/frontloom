// 使用本地静态资源和模拟响应验证设计方向弹窗，无需模型或运行中的服务。
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROME_BIN});
  try {
    const page = await browser.newPage({locale: 'zh-CN'});
    page.setDefaultTimeout(5000);
    const project = {id: 'test', name: '书店', source: {readable: false}, artifacts: [],
      pages: [{id: 'home', title: '首页', selected: true, document: '预约阅读'}],
      analysis: {scope: 'full', inventory_confirmed: true, design_brief: '自然风格'}};
    const directions = [1, 2, 3].map(i => ({name: `方向${i}`, style: '自然', layout: '单列', suitable_for: '书店；阅读', prompt: `设计${i}`}));
    let requests = 0;
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const file = new URL(route.request().url()).pathname;
      if (file === '/' || file.startsWith('/static/')) return route.fulfill({path: path.join(__dirname, '../frontloom/static', file === '/' ? 'index.html' : file.slice(8))});
      if (file === '/api/config') return route.fulfill({json: {ai_configured: false, channel_configurable: true, image_configured: true}});
      if (file === '/api/projects') return route.fulfill({json: [project]});
      if (file === '/api/projects/test/access') return route.fulfill({json: project});
      if (file === '/api/projects/test/design-directions') {
        const headers = route.request().headers();
        assert.equal(headers['x-frontloom-text-base-url'], 'https://relay.test');
        assert.equal(headers['x-frontloom-text-key'], 'key');
        assert.equal(headers['x-frontloom-text-model'], 'browser-model');
        assert.equal(headers['x-frontloom-text-protocol'], 'anthropic');
        requests++;
        if (requests === 1) return route.fulfill({status: 502, json: {detail: '模型返回的设计方向格式不完整，请重试。'}});
        return route.fulfill({json: {directions}});
      }
      return route.fulfill({json: {}});
    });
    await page.addInitScript(() => {
      localStorage.setItem('frontloom-last-project', 'test');
      localStorage.setItem('frontloom-relay', JSON.stringify({
        textBase: 'https://relay.test', textKey: 'key', textModel: 'browser-model', textProtocol: 'anthropic',
      }));
    });
    await page.goto('http://frontloom.test/#design');
    await page.click('#openDesignRevision');
    const dialog = page.locator('#canvasInspector[open]');
    await dialog.locator('#designScenarioNew').check();
    const control = dialog.locator('#generateDesignDirections');
    const status = dialog.locator('#designDirectionsStatus');
    const generate = dialog.locator('#generateBtn');
    await control.click();
    await status.filter({hasText: '设计方向生成失败：模型服务未能完成请求'}).waitFor();
    assert.doesNotMatch(await dialog.innerText(), /正在生成设计方向|生成中/);
    assert.match(await control.innerText(), /重试/);
    assert(await control.isEnabled());
    assert(await generate.isDisabled());
    assert.match(await dialog.locator('#designGenerateHelp').innerText(), /生成并选中/);
    await control.click();
    await status.filter({hasText: '方向已生成'}).waitFor();
    assert.equal(requests, 2);
    assert.equal(await dialog.locator('.design-direction-option:visible').count(), 3);
    assert.equal(await dialog.locator('input[name=designDirection]:checked').inputValue(), '设计1');
    assert(await generate.isEnabled());
    assert.deepEqual(errors, []);
    console.log('PASS: 设计方向失败提示、弹窗内重试、选中方向并解锁生图');
  } finally {
    await browser.close();
  }
})();
