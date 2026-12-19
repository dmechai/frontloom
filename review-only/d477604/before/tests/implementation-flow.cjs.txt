// dme-test node tests/implementation-flow.cjs · isolated local assets and simulated API only.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const firstScreen = require('./first-screen.cjs');
const path = require('node:path');
const pages = Array.from({length: 6}, (_, i) => ({id: `p${i}`, title: `页面 ${i}`, path: '/' + 'long-route'.repeat(8) + i,
  selected: true, document: '页面功能', brief_revision: 1, document_stale: i === 4}));
const fixture = {id:'preview', name:'测试项目', path:'/fixture', writable:true, source:{readable:true,indexed_files:6},
  analysis:{scope:'full',inventory_confirmed:true,design_brief:'共享设计方向'}, pages,
  artifacts:pages.map((p,i)=>({id:'a'+i,page_id:p.id,approved:i!==3,reviewed_revision:1,filename:i+'.png'})),
  deployment:{target:'8795',worker_ready:true,enabled:false}};
const coverage = [{title:'页面 0',page_id:'p0',files:'global.css',file_impact:{'global.css':'includes_unselected_pages'},unselected_page_impacts:['p1']}];
const render_check={version:'v',status:'passed',pages:[{page_id:'p0',status:'passed',issues:[]}]};
const proposal = {render_check,token:'one',diff:'--- global.css\n+++ global.css\n@@ -1 +1 @@\n-a\n+b\n',coverage,validation:{checked:[],skipped:['global.css']},
  basis:{project_path:'/fixture',scope:'full',page_ids:['p0'],pages:[{id:'p0',title:'页面 0',brief_revision:1,artifact_id:'a0'}]},verification:{valid:true}};
const receipt = {render_check,source_state:'written',task_id:'write',at:'2026-12-15T00:00:00Z',files:['global.css'],pages:coverage,skipped:['global.css'],preview_hashes:{},deployment_token:'fixture'};
async function exercise(browser,width,height) {
  const page = await browser.newPage({viewport:{width,height},locale:'zh-CN'});
  page.setDefaultTimeout(5000);
  const errors = [], jobs = [], writes = [];
  page.on('pageerror', e=>errors.push(e.stack));
  page.on('console', m=>{if(m.type()==='error') errors.push(m.text());});
  page.on('response', r=>{if(r.status()>=400) errors.push(r.url());});
  let report=render_check;
  let status = 'idle', release, eligibilityPages = pages;
  const hold = new Promise(resolve => {release = resolve;});
  await page.route('**/*', async route=>{
    const req=route.request(), url=new URL(req.url()), name=url.pathname;
    if (name==='/' || name.startsWith('/static/')) return route.fulfill({path:path.join(__dirname,'../frontloom/static',name==='/'?'index.html':name.slice(8))});
    if(name.startsWith('/api/artifacts/') || name.includes('/images/')) return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'});
    let json = name==='/api/projects'?[]:{ai_configured:true};
    if(name.endsWith('/eligibility')) {
      const all = eligibilityPages !== pages;
      json = {
        pages: eligibilityPages.map(({id,title,path},i)=>({page_id:id,title,path,can_generate:i<3,
          reasons:i<3?[]:[['design_not_approved','brief_missing_or_stale','source_unreadable'][i-3] || 'not_selected']})),
        file_owners: {'global.css':all?[]:['p0','p1','p2'],'pair.css':['p0','p1'],'a.html':['p0'],'b.html':['p1'],'c.html':['p2']},
      };
    }
    if(name.endsWith('/jobs')) {
      if(req.method()==='POST') {
        jobs.push(req.postDataJSON());
        if(jobs.length===1) await hold;
        status=jobs.length===1?'failed':'ready';
      }
      json={status,proposal:{...proposal,render_check:report}};
    }
    if(name.endsWith('/delivery-state')) json={source_state:'written',preview_state:'unchanged',task_id:'write'};
    if(name.endsWith('/apply')) { writes.push(req.postDataJSON()); status='complete'; json=receipt; }
    return route.fulfill({json});
  });
  const click = id=>page.locator('#'+id).click();
  const check = async ()=>{
    const size = await page.evaluate(()=>[document.documentElement.scrollWidth,document.documentElement.clientWidth]);
    assert(size[0]<=size[1],String(size)); assert.deepEqual(errors,[]);
  };
  try {
    await page.goto('http://localhost/#setup');
    await firstScreen(page, 'submitProject');
    await page.evaluate(data=>{config={ai_configured:true};openProject(data);},fixture);
    await page.waitForSelector('#projectNext:enabled');
    await firstScreen(page, 'projectNext');
    await click('projectNext');
    await firstScreen(page, 'confirmInventoryScope');
    await click('specNav');
    await page.waitForSelector('#briefsPagePanel');
    await firstScreen(page, 'briefsContinue');
    for(const banner of [false,true]) {
      const [board,list,shared,brief] = await page.evaluate(show=>{
        $('sourcePreparation').hidden=!show;
        $('sourcePreparation').textContent=show?'正在进行源码分析…':'';
        return ['.inventory-board','.spec-document-list','#briefsSharedPanel','#briefsPagePanel'].map(s=>document.querySelector(s).getBoundingClientRect().toJSON());
      },banner);
      console.log(width,banner,[board,list,shared,brief].map(r=>[r.x,r.y,r.width].map(Math.round)));
      assert(Math.abs(list.x-board.x)<3 && Math.abs(list.y-board.y)<3);
      assert(Math.abs(shared.width-brief.width)<3 && Math.abs(shared.x-brief.x)<3 && Math.abs(shared.y-brief.bottom)<48);
      if(width>1000) assert(brief.width>board.width*.63 && Math.abs(brief.y-list.y)<3 && brief.x-list.right<28);
      else assert(brief.width>board.width*.95 && brief.y-list.bottom<30);
      await check();
    }
    await click('briefsContinue');
    await firstScreen(page, 'openDesignRevision');
    if (width === 375) {
      const layout = await page.evaluate(() => {
        const route = $('designTargetPath'), title = $('designCurrentTitle');
        const original = route.textContent, name = title.textContent;
        title.textContent = 'Front Loom — 前端设计工作台';
        route.textContent = '/';
        const short = route.getBoundingClientRect(), heading = title.getBoundingClientRect();
        const shortWidth = document.documentElement.scrollWidth;
        route.textContent = '/' + 'x'.repeat(150);
        const long = route.getBoundingClientRect(), longWidth = document.documentElement.scrollWidth;
        route.textContent = original; title.textContent = name;
        return {offset:Math.abs(short.top-heading.top), short:short.height, long:long.height, shortWidth, longWidth, viewport:innerWidth};
      });
      console.log('画布路径', layout);
      assert(layout.short > 0 && layout.offset < layout.short);
      assert(layout.long >= 2 * layout.short);
      assert(layout.shortWidth <= layout.viewport && layout.longWidth <= layout.viewport);
      await check();
    }
    await click('designPendingLink');
    await page.waitForSelector('#reviewPrepare:enabled');
    await firstScreen(page, 'reviewPrepare');
    assert.equal(await page.locator('#workspaceStages [aria-current="step"]').getAttribute('id'), 'designNav');
    await click('reviewPrepare');
    await page.waitForSelector('#planGenerate:enabled');
    await page.locator('#planGenerate').scrollIntoViewIfNeeded();
    await firstScreen(page, 'planGenerate');
    const boxes=page.locator('#planTargetPages input');
    const checked=()=>page.locator('#planTargetPages input:checked').count();
    assert.equal(await checked(),3); assert.equal(await page.locator('#planTargetPages input:disabled').count(),3);
    assert.equal(await page.locator('#includeShared').isChecked(),true);
    await firstScreen(page, 'planGenerate');
    await check();
    const checkImpact = async expected => {
      const counts = Object.entries(expected).map(([type,names])=>`${names.length} 个${type}`);
      const summary = counts.length ? `另影响 ${counts.join('、')}` : '未影响其他页面或子项';
      const checkAction = async text => {
        await page.locator(`#sharedImpactAction:text-is("${text}")`).waitFor();
        assert.equal(await page.innerText('#sharedImpactText'), `${summary} · 2 个共享文件`);
        assert(await page.locator('#sharedImpactSummary').evaluate(el=>{
          const style = getComputedStyle(el), arrow = getComputedStyle(el,'::after');
          const action = el.lastElementChild.getBoundingClientRect(), box = el.getBoundingClientRect();
          return style.display==='flex' && style.flexWrap==='nowrap' && style.alignItems==='center' &&
            arrow.content!=='none' && parseFloat(arrow.width)>0 && action.right+parseFloat(arrow.width)<=box.right &&
            Math.abs(action.top+action.height/2-box.top-box.height/2)<1 && el.scrollWidth<=el.clientWidth;
        }));
        await check();
      };
      await checkAction('展开详情');
      await click('sharedDetails summary');
      await checkAction('收起详情');
      const detail = await page.innerText('#sharedPreview');
      const groups = {};
      for (const [,type,names] of detail.matchAll(/^(页面|弹窗|状态)：(.+)$/gm)) {
        groups[type] = [...new Set([...(groups[type] || []), ...names.split('、')])];
      }
      assert.deepEqual(groups, expected);
      if (!counts.length) assert.equal(detail.match(/目标内共享/g)?.length, 2);
      if (counts.length && !expected.页面) assert.doesNotMatch(detail,/页/);
      await click('sharedDetails summary');
      await checkAction('展开详情');
    };
    await checkImpact({});
    await boxes.nth(1).uncheck();
    await checkImpact({页面:['页面 1']});
    await click('targetClear'); assert.equal(await checked(),0); assert(await page.isDisabled('#planGenerate'));
    await boxes.first().check(); await click('targetInvert'); assert.equal(await checked(),2);
    await click('pageOnly'); await click('autoRepair'); await click('planGenerate'); await click('interactionAccept');
    await page.waitForSelector('#planGenerate:disabled');
    assert.equal(await page.locator('#planTargetPages input:enabled').count(),0);
    release(); await page.waitForSelector('#planGenerate:enabled');
    assert.equal(await checked(),2); assert(await page.isChecked('#pageOnly'));
    await click('targetInvert'); assert.equal(await checked(),1);
    assert.match(await page.innerText('#targetSummary'),/1 个文件/);
    await click('includeShared');
    await checkImpact({页面:['页面 1','页面 2']});
    await click('specNav'); await click('implementationNav'); assert.equal(await checked(),1);
    await click('autoRepair'); await click('planGenerate'); await click('interactionAccept');
    await page.waitForSelector('#applyImplementation:enabled');
    assert.deepEqual(jobs,[{auto_repair:false,page_ids:['p1','p2'],shared_file_policy:'page_only'},{auto_repair:true,page_ids:['p0'],shared_file_policy:'include_shared'}]);
    assert(!await page.isVisible('#implementationReview')); await check();
    assert.equal(await page.locator('#toggleDiff:visible').count(),1);
    await firstScreen(page, 'applyImplementation');
    await click('applyImplementation'); assert.equal(writes.length,0);
    assert.match(await page.innerText('#implementationConfirm'),/页面 1/);
    await click('implementationConfirmApply'); await page.waitForSelector('#writeOutcome');
    assert.deepEqual(writes,[{token:'one'}]);
    const verify=async()=>{
      const text=await page.innerText('#implementation');
      assert.match(text,/已写入 · 待验证/); assert.doesNotMatch(text,/尚未写入源码|暂无可审阅|尚无待写入|准备写回源码|方案已生成/);
      await firstScreen(page, 'deployImplementation'); await check();
    };
    await verify();
    await page.reload();
    await page.evaluate(data=>openProject(data),{...fixture,write_receipt:receipt,deployment:{...fixture.deployment,enabled:true}});
    await page.waitForSelector('#writeOutcome'); await verify();
    status='idle';
    const children = ['dialog','state'].flatMap((category,k)=>Array.from({length:10+k},(_,i)=>({
      id:category+i, category, title:(k?'状态':'弹窗')+i, path:`/#${category}${i}`, selected:false,
    })));
    const childGroups = {弹窗:children.slice(0,10).map(p=>p.title), 状态:children.slice(10).map(p=>p.title)};
    for (const mixed of [true,false]) {
      eligibilityPages = [...pages.slice(0,mixed?6:3),...children];
      await page.evaluate(data=>openProject(data),{...fixture,id:mixed?'global':'children',pages:eligibilityPages});
      await page.waitForSelector('#planGenerate:enabled');
      await checkImpact(mixed ? {页面:['页面 3','页面 4','页面 5'],...childGroups} : childGroups);
    }
    eligibilityPages = pages;
    status='ready';
    for(const [grade,code] of [['design','distorted'],['layout','narrow_primary'],['unverified','vision'],['minor','weight']]) {
      report={version:'this-version',status:grade,pages:[{page_id:'p0',status:grade,issues:[{status:grade,code,width:390,message:'HTTP 502 /root/private'}],
        images:{approved:'design',before:{390:'old'},current:{390:'new'}}}]};
      await page.evaluate(data=>openProject(data),{...fixture,id:grade});
      const area=page.locator(`#renderResult[data-status="${grade}"]`);
      await area.waitFor();
      assert.doesNotMatch(await area.innerText(),/HTTP|private/);
      assert(!await page.isVisible('#deployImplementation'));
      assert.equal(await page.isVisible('#applyImplementation'),grade==='minor');
      if(grade==='unverified') {
        assert(await page.isVisible('#planModelSettings'));
        assert.doesNotMatch(await area.innerText(),/走样/);
      } else {
        if(grade!=='minor') await area.locator('.render-compare summary').click();
        assert.equal(await area.locator('select').inputValue(),'390');
        assert.equal(await area.locator('figure:visible').count(),width<768?1:3);
        if(width<768) {
          await area.getByRole('button',{name:'修改前',exact:true}).click();
          assert.match(await area.locator('figure:visible img').getAttribute('src'),/images\/this-version\/old$/);
        }
        await area.locator('select').selectOption('1440');
        assert.match(await area.innerText(),/本页未保存/);
      }
      await check();
    }
    report=render_check;
    await page.evaluate(data=>openProject(data),{...fixture,id:'readonly',writable:false});
    await page.waitForSelector('#exportDiff');
    assert(!await page.isVisible('#applyImplementation'));
    await page.evaluate(()=>{location.hash='implementationReview';});
    await page.waitForSelector('#implementationReview'); await check();
    await page.click('[data-impl-view="checks"]'); await page.waitForSelector('#implementationChecksPanel');
    await page.click('[data-impl-view="skipped"]'); await page.waitForSelector('#implementationSkippedPanel');
    await click('toggleDiff'); assert(!await page.isVisible('#implementationReview'));
    await page.evaluate(data=>openProject(data),{...fixture,id:'scratch',path:'',source_mode:'scratch'});
    await page.waitForSelector('#exportBtn'); assert(!await page.isVisible('#planGenerate')); await check();
  } catch(e) {console.error(errors,(await page.innerText('body')).slice(0,700));throw e;}
  finally {await page.close();}
}
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {for(const [w,h] of [[1440,900],[375,812]]) await exercise(browser,w,h);}
  finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
