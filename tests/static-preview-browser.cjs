const { chromium } = require('playwright');
const assert = require('node:assert/strict');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    const context = await browser.newContext();
    const base = new URL(process.env.STATIC_PREVIEW_URL);
    await context.addCookies([{ name: 'frontloom_workspace', value: 'synthetic-workspace',
      url: base.origin, httpOnly: true, sameSite: 'Lax' }]);
    const directPage = await context.newPage();
    const directResponse = await directPage.goto(process.env.STATIC_PREVIEW_FRAME_URL);
    assert.equal(directResponse.status(), 404);
    await directPage.close();
    const page = await context.newPage();
    await page.goto(base.href, { waitUntil: 'networkidle' });
    const frameElement = page.locator('iframe');
    assert.equal(await frameElement.getAttribute('sandbox'), 'allow-scripts');
    const frame = page.frameLocator('iframe');
    await frame.locator('body').waitFor();
    await frame.locator('html').evaluate(() => new Promise(resolve => {
      const check = () => document.documentElement.dataset.workbench === 'blocked' ? resolve(true) : setTimeout(check, 10);
      check();
    }));
    assert.equal(await frame.locator('html').evaluate(() => document.documentElement.dataset.ready), 'yes');
    assert.equal(await frame.locator('html').evaluate(() => {
      try { void parent.document.documentElement; return false; } catch (error) { return error.name === 'SecurityError'; }
    }), true);
    assert.equal(await page.evaluate(() => document.querySelector('iframe').contentDocument), null);
    assert.equal(await frame.locator('html').evaluate(() => { try { return document.cookie; } catch (_) { return ''; } }), '');
    assert.equal(await frame.locator('html').evaluate(() => document.documentElement.dataset.workbench), 'blocked');
    const aboutNavigation = page.waitForEvent('framenavigated', frame => frame.url().endsWith('/about.html'));
    await frame.locator('a[href$="about.html"]').click();
    await aboutNavigation;
    assert.match(await frame.locator('body').innerText(), /Home/);
    const homeNavigation = page.waitForEvent('framenavigated', frame => frame.url().endsWith('/index.html'));
    await frame.getByRole('link', { name: 'Root' }).click();
    await homeNavigation;
    assert.equal(await frame.locator('html').evaluate(() => document.documentElement.dataset.ready), 'yes');
    await context.close();
    console.log('STATIC_PREVIEW_BROWSER_OK');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
