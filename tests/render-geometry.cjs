const assert = require('node:assert/strict');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
    args: process.getuid && process.getuid() === 0 ? ['--no-sandbox', '--disable-background-networking'] : ['--disable-background-networking'],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1024, height: 900 } });
    const measure = () => page.evaluate(() => {
      const vw = document.documentElement.clientWidth;
      const main = document.querySelector('main');
      const box = main.getBoundingClientRect();
      const bodyText = (main.innerText || '').trim();
      return {
        width: box.width,
        left: box.left,
        rightGap: vw - box.right,
        overflow: document.documentElement.scrollWidth > vw + 2,
        incident: box.width < vw * .35 && bodyText.length > 0 && vw - box.right > vw * .35 && box.left < vw * .1,
      };
    });

    await page.setContent(`<!doctype html><style>
      * { box-sizing: border-box }
      body { margin:0 }
      .layout { display:grid; grid-template-columns:16% minmax(0,1fr); width:100vw }
      aside { display:none }
      main { min-width:0; padding:12px }
    </style><div class="layout"><aside>Hidden sidebar</aside><main><h1>Source inventory</h1><p>Page content should use the available width.</p><button>Continue</button></main></div>`);
    const incident = await measure();
    // 执行独立体检服务的实际定位逻辑，不再复制一份选择器采集规则。
    const service = require('node:fs').readFileSync(require('node:path').join(__dirname, '../frontloom/render_service/app.py'), 'utf8');
    const inspect = service.match(/result = await page\.evaluate\("""([\s\S]*?)"""\)/)[1];
    const result = await page.evaluate(`(${inspect})()`);
    assert.equal(result.narrowPrimary, true);
    assert.deepEqual(result.repairAnchors, ['.layout']);
    assert.ok(incident.width < 180, `expected narrow 16% column, got ${incident.width}`);
    assert.equal(incident.incident, true, '16% content column with a large adjacent blank must hard-fail');
    assert.equal(incident.overflow, false);

    await page.setContent(`<!doctype html><style>
      * { box-sizing: border-box }
      body { margin:0; min-height:100vh; display:grid; place-items:center }
      main { width:min(320px, calc(100vw - 32px)); padding:24px }
    </style><main><h1>Sign in</h1><p>Enter your account details.</p><button>Continue</button></main>`);
    const normal = await measure();
    assert.equal(normal.incident, false, 'a centered narrow form is intentional, not a squeezed page');
    assert.equal(normal.overflow, false);
    console.log('render geometry regression passed: 16% collapse blocked, centered form allowed');
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
