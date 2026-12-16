const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const url = process.env.FRONTLOOM_TEST_URL;
const legacy = !!process.env.BASELINE;
(async () => {
 const browser = await chromium.launch({executablePath:process.env.CHROME_BIN});
 const errors = [];
 let page;
 async function connect(kind) {
   page = await browser.newPage({viewport:{width:1440,height:900}});
   page.setDefaultTimeout(5000);
   page.on('pageerror', e=>errors.push(e.message));
   const path = await (await page.request.get(url+'/fixture/'+kind)).json();
   await page.goto(url+'/#setup');
   await page.fill('#projectPath',path);
   const start = Date.now();
   await page.click('#submitProject');
   await page.waitForFunction(()=>project?.id && !projectConnecting);
   await page.click('#inventoryNav');
   await page.waitForURL('**/#inventory');
   if(legacy){await page.click('#analyzeBtn'); await page.click('#interactionAccept');}
   if(kind==='seven') await page.locator('#pageList input[type=checkbox]:enabled').first().waitFor();
   return Date.now()-start;
 }
 const log = async () => (await page.request.get(url+'/fixture/log')).json();
 try {
  for(const count of [1,7]) {
   const elapsed = await connect('seven');
   const initial = await log();
   if(!legacy) assert.equal(initial.length,0);
   await page.waitForFunction(()=>!inventoryBusy());
   const heights=[];
   for(const width of [375,1440]) {
     await page.setViewportSize({width,height:width===375?812:900});
     if (!legacy) {
       const layout = await page.evaluate(() => {
         const buttons = ['scopeFull','scopeSingle','analyzeBtn'].map(id => {
           const el = $(id), style = getComputedStyle(el);
           const {top,bottom,left,right,width,height} = el.getBoundingClientRect();
           return {id,top,width,height,visible:style.visibility==='visible' && style.display!=='none' &&
             top>=0 && left>=0 && right<=innerWidth && bottom<=innerHeight && width>0 && height>0,
             minHeight:parseFloat(style.minHeight)};
         });
         return {buttons, line:document.querySelector('.inventory-scope-line').clientWidth,
           overflow:document.documentElement.scrollWidth-innerWidth};
       });
       assert.equal(layout.overflow,0);
       assert(layout.buttons.every(b=>b.visible));
       if (width===375) {
         const [full,single,analyze] = layout.buttons;
         assert(Math.abs(full.top-single.top)<0.1);
         assert(Math.abs(full.width-single.width)<0.1);
         assert(Math.abs(analyze.width-layout.line)<1);
         assert(layout.buttons.every(b=>b.height>=43.99 && b.minHeight>=44));
       }
     }
     heights.push(await page.evaluate(()=>[document.documentElement.scrollHeight,document.documentElement.scrollWidth,Math.round($('confirmInventoryScope').getBoundingClientRect().bottom)]));
     await page.screenshot({path:`${process.env.TMPDIR}/${legacy?'old':'new'}${width}.png`,fullPage:true});
   }
   console.log({count,elapsed,heights,initial:initial.length});
   if(!legacy) {
     if(count===1) await page.locator('#pageList input[type=checkbox]').first().check();
     else await page.click('#selectAllPageTypes');
     await page.click('#confirmInventoryScope');
     await page.waitForURL('**/#spec');
     assert(await page.evaluate(()=>inventoryBusy()));
     await page.waitForFunction(()=>!inventoryBusy());
   }
   const facts = await page.evaluate(()=>project.pages.filter(p=>p.source_fingerprint).length);
   console.log({facts,calls:await log()});
   assert.equal(facts,legacy?7:count);
   if(!legacy) assert(await page.evaluate(()=> !project.analysis.image_plan && project.analysis.source_coverage.complete));
   if (!legacy && count===1) {
     await page.click('#briefsEditMode');
     await page.fill('#sharedDesignBrief','统一使用绿色高对比按钮');
     await page.click('#saveSharedDesignBrief');
     await page.waitForFunction(()=>$('briefsSharedEdit').classList.contains('hidden'));
     await page.fill('#briefsMarkdown','展示时间列表与确认按钮');
     await page.click('[data-brief-control^="save:"]');
     await page.click('#briefsContinue');
     await page.waitForURL('**/#design');
     await page.click('#openDesignRevision');
     await page.evaluate(()=>{for(const el of document.querySelectorAll('details:has(#preservationRules)')) el.open=true;});
     await page.route('**/design-rules', route=>route.fulfill({status:503,json:{detail:'临时失败'}}),{times:1});
     await page.fill('#preservationRules','绿色');
     await page.click('#retryDesignRules');
     await page.waitForFunction(()=>$('designRulesFeedback').textContent==='已保存');
     await page.locator('details:has(#designNotes) summary').click();
     await page.fill('#designNotes','保留日期');
     await page.click('#saveDesignNotes');
     await page.waitForFunction(()=>$('saveDesignNotes').hidden);
     await page.fill('#preservationRules','新规则');
     await page.click('#generateBtn');
     await page.click('#acceptDesignConfirm');
     await page.waitForFunction(()=>project.artifacts.length===1);
     assert(await page.evaluate(()=>project.analysis.preservation_rules.includes('新规则')&&!project.analysis.image_plan));
   }
   if (!legacy && count===7) {
     await page.click('#briefsEditMode');
     await page.fill('#sharedDesignBrief','统一导航');
     await page.click('#saveSharedDesignBrief');
     await page.waitForFunction(()=>$('briefsSharedEdit').classList.contains('hidden'));
     await page.evaluate(async()=>{
       for (const p of project.pages) await api(`/pages/${project.id}/${p.id}`,json('PATCH',{document:`展示${p.title}`,expected_document:p.document||''}));
     });
     await page.reload();
     await page.waitForFunction(()=>project?.pages.every(p=>p.document) && !projectConnecting);
     await page.click('#designNav');
     await page.click('.design-batch > summary');
     assert(await page.isVisible('#batchDesign'));
     const summary=await page.innerText('#designCoverage');
     assert.match(summary,/未出稿 7/);
     await page.click('#designNextLink');
     assert.equal(await page.innerText('#reviewCoverage'),summary);
     await page.click('#designNav');
     await page.waitForSelector('.design-batch > summary');
     if (!await page.locator('.design-batch').evaluate(el=>el.open)) await page.click('.design-batch > summary');
     await page.click('#batchDesign');
     await page.waitForFunction(()=>project.plan_run?.status==='done' && project.artifacts.length===7,null,{timeout:15000});
     assert.equal(await page.evaluate(()=>project.artifacts.length),7);
   }
   await page.close();
  }
  if (!legacy) {
    await connect('seven');
    const boxes = page.locator('#pageList input[type=checkbox]');
    const selected = () => page.evaluate(()=>project.pages.filter(p=>p.selected).map(p=>p.id));
    const ids = await page.evaluate(()=>project.pages.map(p=>p.id));
    await boxes.first().check();
    await page.waitForFunction(()=>!$('confirmInventoryScope').disabled);
    const openSettings = async () => { if (!await page.isVisible('#scopeSingle')) await page.click('#scanSettings > summary'); };
    await openSettings();
    await page.click('#scopeSingle');
    assert.deepEqual(await selected(),[ids[0]]);
    await page.click('#scopeFull');
    await boxes.nth(1).check();
    await page.waitForFunction(()=>!$('confirmInventoryScope').disabled);
    const patches = [];
    page.on('request', r=>{if(r.method()==='PATCH') patches.push(r.url());});
    await page.click('#scopeSingle');
    await page.click('#interactionAccept');
    await page.waitForFunction(()=>$('analysisScope').value==='single');
    assert.deepEqual(await selected(),[]);
    assert.equal(await page.locator('#pageList input:checked').count(),0);
    assert(await page.isDisabled('#confirmInventoryScope'));
    assert(await page.isDisabled('#selectAllPageTypes'));
    await boxes.nth(2).check();
    assert.deepEqual(await selected(),[ids[2]]);
    await page.click('#scopeFull');
    assert.deepEqual(await selected(),ids.slice(0,2));
    await page.click('#scopeSingle');
    await page.click('#interactionAccept');
    await page.waitForFunction(()=>$('analysisScope').value==='single');
    await boxes.nth(2).check();
    await page.click('#confirmInventoryScope');
    await page.waitForURL('**/#spec');
    await page.waitForFunction(()=>!inventoryBusy());
    await page.click('#inventoryNav');
    await page.reload();
    await page.waitForFunction(()=>project?.analysis?.scope==='single' && !projectConnecting);
    assert.deepEqual(await selected(),[ids[2]]);
    await boxes.first().check();
    assert.deepEqual(await selected(),[ids[0]]);
    await openSettings();
    await page.click('#scopeFull');
    assert.deepEqual(await selected(),[ids[2]]);
    assert.deepEqual(patches,[]);
    await page.close();
  }
  if (!legacy) for(const kind of ['empty','spa']) {
    await connect(kind);
    await page.waitForSelector('#manualCandidate');
    assert(await page.isVisible('#manualCandidate'));
    await page.click('#manualCandidate');
    await page.fill('#pageTitle','账户');
    await page.fill('#pagePath', kind==='empty'?'dynamic.js':'account.js');
    await page.click('#pageDialog button.primary');
    await page.click('#confirmInventoryScope');
    await page.waitForURL('**/#spec');
    await page.waitForFunction(()=>!inventoryBusy());
    assert(await page.evaluate(()=>project.pages.some(p=>p.priority==='manual'&&p.analysis_status==='ready')));
    await page.click('#inventoryNav');
    if (!await page.isVisible('#analyzeBtn')) await page.click('#scanSettings > summary');
    const discoveryStarted = page.waitForResponse(r=>r.url().endsWith('/api/analyze/jobs'));
    await page.click('#analyzeBtn');
    await page.click('#interactionAccept');
    await discoveryStarted;
    await page.waitForFunction(()=>!inventoryBusy());
    assert((await log()).some(keys=>keys.includes('structure')));
    await page.close();
  }
  if (!legacy) {
    await connect('seven');
    const target = await page.evaluate(async () => {
      const ids = project.pages.map(p=>p.id);
      const confirm = id => api(`/projects/${project.id}/inventory-scope`, json('POST',{selected_page_ids:[id]}),'text');
      await confirm(ids[0]);
      await api(`/analyze/jobs/${project.id}/cancel`, json('POST',{}));
      await confirm(ids[1]);
      await confirm(ids[2]);
      return ids[2];
    });
    await page.reload();
    await page.waitForFunction(id=>project?.pages.some(p=>p.id===id && p.analysis_status==='ready'),target,{timeout:12000});
    assert.deepEqual(await page.evaluate(()=>project.pages.filter(p=>p.source_fingerprint).map(p=>p.id)),[target]);
    await page.close();
  }
  assert.deepEqual(errors,[]);
  console.log('PASS');
 } catch(e){ console.error(errors); if(!page.isClosed()) console.error((await page.innerText('body')).slice(0,650)); throw e; }
 finally {await browser.close();}
})();
