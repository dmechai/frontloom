import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const base = process.env.REPORT_DIR || path.resolve('reports/screenshots');
fs.mkdirSync(base, { recursive: true });
const metrics = [];
  const blockedMutations = [];
  const appErrors = [];

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on('pageerror', error => appErrors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') appErrors.push(msg.text()); });
  page.on('request', req => { if (new URL(req.url()).origin === 'https://test-frontloom.dmechai.com' && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method())) blockedMutations.push(`${req.method()} ${new URL(req.url()).pathname}`); });
  await page.route('**/api/**', async route => {
    const request = route.request();
    if (request.method() !== 'GET' && request.method() !== 'HEAD') {
      await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ detail: '测试只读拦截：未发送写操作' }) });
      return;
    }
    const pathname = new URL(request.url()).pathname;
    const body = pathname === '/api/projects' ? [] : pathname === '/api/config' ? { ai_configured: true, image_configured: true } : {};
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('https://test-frontloom.dmechai.com/', { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(600);
  const initialNav = await page.locator('#workspaceStages > a').evaluateAll(els => els.map(el => ({ id: el.id, text: el.innerText.trim(), visible: !!el.getClientRects().length })));
  const pages = Array.from({ length: 6 }, (_, i) => ({ id: `ux-page-${i + 1}`, title: ['首页', '商品列表', '商品详情', '购物车', '订单确认', '会员中心'][i], path: ['/', '/products', '/products/item', '/cart', '/checkout', '/account'][i], selected: true, document: `# ${['首页', '商品列表', '商品详情', '购物车', '订单确认', '会员中心'][i]}\n\n页面用途与交互状态说明。`, design_notes: '', brief_revision: 1 }));
  await page.evaluate(({ pages }) => {
    const fixture = { id: 'ux-review-isolated-fixture', name: '隔离复测样本', path: '/readonly/fixture', source_mode: 'connected', writable: false, source: { readable: true, indexed_files: 12 }, pages, artifacts: [], analysis: { scope: 'full', inventory_confirmed: true, design_brief: '统一视觉方向：清晰层级、稳定留白、明确操作反馈。', design_system: { mood: '克制、清晰' }, image_plan: pages.map(p => ({ title: p.title, page_ids: [p.id] })) }, inventory_job: { status: 'ready', scope: 'full' }, plan_run: null };
    project = fixture;
    if (typeof openProject === 'function') openProject(fixture);
    if (typeof renderInventoryOverview === 'function') renderInventoryOverview();
    if (typeof renderPages === 'function') renderPages();
    if (typeof renderDesignTargets === 'function') renderDesignTargets();
    if (typeof renderArtifacts === 'function') renderArtifacts();
  }, { pages });
  await page.waitForTimeout(250);

  for (const viewport of [{ width: 1440, height: 900, key: 'desktop' }, { width: 375, height: 812, key: 'mobile' }]) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    for (const stage of [
      { key: 'setup', nav: '#setup' }, { key: 'inventory', nav: '#inventory' },
      { key: 'spec', nav: '#spec' }, { key: 'design', nav: '#design' },
      { key: 'review', nav: '#design-review' }, { key: 'implementation', nav: '#implementation' },
    ]) {
      await page.evaluate(({ stage }) => {
        document.body.dataset.workspaceStage = stage.key;
        history.replaceState(null, '', stage.nav);
        if (typeof updateBriefsNavigation === 'function') updateBriefsNavigation();
      }, { stage });
      await page.waitForTimeout(100);
      const measurement = await page.evaluate(({ viewport, stage }) => {
        const nav = [...document.querySelectorAll('#workspaceStages > a')];
        const main = document.querySelector('#workspace');
        const doc = document.querySelector('#pagesPanel .briefs-main');
        const right = document.documentElement.scrollWidth;
        return {
          viewport: viewport.key, stage: stage.key, innerWidth, scrollWidth: right, overflow: right > innerWidth,
          nav: nav.map(a => ({ id: a.id, label: a.innerText.trim(), visible: !!a.getClientRects().length })),
          activeNav: nav.filter(a => a.getAttribute('aria-current') === 'step').map(a => a.id),
          mainWidth: main?.getBoundingClientRect().width ?? null,
          documentMainWidth: doc?.getBoundingClientRect().width ?? null,
          documentMainRightGap: doc ? Math.round(innerWidth - doc.getBoundingClientRect().right) : null,
          inventoryConfirm: (() => { const button = document.querySelector('#confirmInventoryScope'); if (!button) return null; const rect = button.getBoundingClientRect(); return { visible: !!button.getClientRects().length, disabled: button.disabled, y: Math.round(rect.y), height: Math.round(rect.height), text: button.innerText.trim() }; })(),
          bodyTextStart: document.body.innerText.slice(0, 220),
        };
      }, { viewport, stage });
      metrics.push(measurement);
      await page.screenshot({ path: path.join(base, `${viewport.key}-${stage.key}.png`), fullPage: true });
    }
  }
  console.log(JSON.stringify({ initialNav, metrics, blockedMutations }, null, 2));
  await context.close();
  await browser.close();
})().catch(error => { console.error('REVIEW_SCRIPT_FAILED', error.stack || error); process.exitCode = 1; });
