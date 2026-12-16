// NODE_PATH=/pw/node_modules CHROME_BIN=/usr/bin/google-chrome dme-test node tests/workspace-layout.cjs
// 仅监听随机本机端口；所有项目、写回记录和请求都在内存中模拟。
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const firstScreen = require('./first-screen.cjs');
const names = ['setup','inventory','spec','design','design-review','implementation','root'];
const titles = ['项目接入','源码盘点','文档与设计简报','设计画布','设计审阅','实现与交付','前端设计工作台'];
const pages = names.map((name,i) => ({id:name,title:titles[i],path:i===6?'/':`/#${name}`,category:'page',selected:true,
  document:`## ${titles[i]}\n\n- **目标**：核对当前项目\n- 保留键盘操作`,brief_revision:'b'.repeat(64),analysis_status:'ready',discovery:'static',
  evidence:['index.html'],suggested_title:i===1?'页面清单':undefined}));
const project = {id:'demo',name:'frontloom',path:'/workspace/frontloom',writable:true,source:{readable:true,indexed_files:64},
  analysis:{scope:'full',on_demand:true,inventory_confirmed:true,design_brief:'## 共享规范\n\n- **导航**：保持一致\n- 浅灰背景，白色卡片'},
  inventory_job:{status:'ready'},pages:[...pages,...['dialog','state'].map(category=>({category,id:category,title:category==='state'?'加载失败':'添加页面',parent_path:'/#inventory',path:'/#'+category}))],
  archived_pages:[{id:'old-root',title:'工作台首页',path:'/'}],
  artifacts:[...names.slice(0,6),'root','briefs'].map((name,i)=>({id:'a'+i,page_id:i<6?name:'old-'+name,filename:name+'.png',created_at:'2026-12-15',approved:true,brief_revision:pages[0].brief_revision})),
  deployment:{target:'8795',reason:'preview_owner_mismatch',enabled:false,worker_ready:true},
  write_receipt:{at:'2026-12-15T14:36:00Z',files:Array.from({length:6},(_,i)=>`src/${i}.js`),pages}};
const staticDir = path.join(__dirname,'../frontloom/static');
const server = http.createServer((req,res)=>{
  const file = new URL(req.url,'http://localhost').pathname;
  if(file==='/' || /^\/static\/(vendor\/)?[\w.-]+\.(css|js)$/.test(file)) {
    res.setHeader('Content-Type',file==='/'?'text/html; charset=utf-8':file.endsWith('.css')?'text/css':'text/javascript');
    res.end(fs.readFileSync(path.join(staticDir,file==='/'?'index.html':file.slice(8)))); return;
  }
  if(file.startsWith('/api/artifacts/demo/') && project.artifacts.some(a=>file.endsWith('/'+a.filename))) {
    if(process.env.LAYOUT_REFS) {
      res.setHeader('Content-Type','image/png');res.end(fs.readFileSync(path.join(process.env.LAYOUT_REFS,path.basename(file))));
    } else {
      res.setHeader('Content-Type','image/svg+xml');res.end('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#def"/></svg>');
    }
    return;
  }
  const routes = {'/api/version':{},'/api/config':{ai_configured:true,image_configured:true},'/api/projects':[project],'/api/projects/demo/access':project,
    '/api/implementation/demo/jobs':{status:'idle'},'/api/implementation/demo/eligibility':{pages:pages.map(p=>({page_id:p.id,can_generate:true})),file_owners:{}}};
  if(!routes[file]) res.statusCode=404;
  res.setHeader('Content-Type','application/json');res.end(JSON.stringify(routes[file] || {}));
});
async function run(browser,width,height) {
  const page=await browser.newPage({viewport:{width,height},locale:'zh-CN'});
  const errors=[];
  page.setDefaultTimeout(4000);
  page.on('pageerror',error=>errors.push(error.message));
  page.on('console',msg=>{if(msg.type()==='error') errors.push(msg.text());});
  page.on('response',r=>{if(r.status()>=400) errors.push(r.url());});
  const base=`http://127.0.0.1:${server.address().port}/`;
  await page.addInitScript(()=>localStorage.setItem('frontloom-last-project','demo'));
  const click=selector=>page.locator(selector).click();
  async function snap(name) {
    await page.waitForTimeout(120);
    const metrics=await page.evaluate(()=>{
      const nodes=[document.documentElement,...document.querySelectorAll('.briefs-card,.setup-panel,.spec-surface,.orphan-design-target,.inventory-record,.design-sidebar,.review-board,.impl-card,dialog[open]')];
      return nodes.filter(n=>n.clientWidth && n.scrollWidth>n.clientWidth+1).map(n=>[n.id||n.className,n.scrollWidth,n.clientWidth]);
    });
    if(metrics.length) errors.push([name,metrics]);
    if(process.env.LAYOUT_OUT) await page.screenshot({path:path.join(process.env.LAYOUT_OUT,`${name}-${width}.png`)});
  }
  const go=async name=>{
    await page.goto(base+'?view='+name+(name==='root'?'':'#'+name));
    if(name!=='setup') await page.waitForSelector('body[data-project-connected=true]');
    assert.equal(await page.isVisible('#project'),['root','setup'].includes(name));
    await snap(name);
  };
  await go('root');await firstScreen(page,'projectNext');
  await go('setup');await firstScreen(page,'submitProject');await click('#scratchStart');await snap('scratch');
  await page.fill('#scratchTitle','保留草稿');await click('#sourceStart');await click('#scratchStart');
  assert.equal(await page.inputValue('#scratchTitle'),'保留草稿');
  await go('inventory');
  assert(await page.locator('#scanSettings').evaluate(el=>!el.open));
  await firstScreen(page,'confirmInventoryScope');
  assert((await page.locator('.inventory-type:visible').first().boundingBox()).y < height - 80);
  assert(await page.isVisible('[data-page-id=inventory] .page-actions'));
  await click('#manualCandidate');await snap('add');await page.selectOption('#pageCategory','dialog');await snap('child');
  assert(await page.isVisible('#pageParent'));await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'manualCandidate');
  await click('#inventoryCategories button:nth-child(2)');await snap('pages');
  await page.fill('#inventorySearch','页面清单');
  assert.equal(await page.locator('.inventory-type:visible').count(),1);
  await page.fill('#inventorySearch','');assert(await page.isVisible('[data-page-id=dialog]'));
  await click('#inventoryCategories button:first-child');await click('#inventoryMore');await snap('expanded');
  const candidate={title:'新的接入页',path:'/#setup',sources:['src/'+ 'x'.repeat(80)]};
  for(const mode of ['update','ambiguous']) {
    const review={id:'change',matches:mode==='update'?['setup']:['setup','root'],target_id:'setup',candidate,reason:'请核对入口',facts:mode==='update'?{purpose:'调整接入流程',features:['浏览项目']}:undefined};
    await page.evaluate(data=>openProject(data),{...project,inventory_reviews:[review]});
    await page.locator('.inventory-compare').first().scrollIntoViewIfNeeded();await snap(mode);
  }
  await page.evaluate(data=>{openProject(data);scrollTo(0,0);},{...project,pages:[],analysis:{scope:'full'},inventory_job:null,artifacts:[],archived_pages:[]});
  await page.locator('#scanSettings').evaluate(el=>el.open=true);
  await snap('scan');
  await go('spec');
  assert(await page.isVisible('#specPagePreview strong'));
  if(width===375) {
    assert(await page.isVisible('#toggleSpecPages'));
    await click('#toggleSpecPages');await click('#specPageChoices label:nth-child(2)');await click('#toggleSpecPages');
    assert.match(await page.innerText('#briefsEditor'),/源码盘点/);
  }
  await page.evaluate(data=>openProject(data),{...project,analysis:{...project.analysis,inventory_confirmed:false}});
  await snap('pending');assert(await page.isVisible('#specPageRecovery'));assert(!await page.isVisible('#briefsContinue'));
  assert(!await page.isVisible('#refreshSource'));
  await go('briefs');assert(await page.isVisible('#specHeading'));
  assert(await page.locator('#briefsSharedPreview strong').count());
  await go('design');await firstScreen(page,'openDesignRevision');
  assert((await page.locator('#canvasViewport').boundingBox()).y<height-100);
  await click('#openArchive');await snap('archive');
  assert(await page.locator('#orphanDesignList').evaluate(el=>el.scrollHeight<=el.clientHeight+1));
  await click('.orphan-design-target:first-of-type input >> nth=0');await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'openArchive');
  const incomplete={...pages[0],document:''};
  await page.evaluate(data=>{openProject(data);scrollTo(0,0);},{...project,pages:[incomplete],artifacts:[],write_receipt:null});
  await snap('empty');assert(await page.isVisible('#completeDesignBrief'));await click('#completeDesignBrief');
  await page.waitForSelector('#briefsMarkdown:visible');
  await go('design-review');assert(!await page.isVisible('#reviewCompareToggle'));
  assert((await page.locator('#reviewPreviews').boundingBox()).y<height-100);
  await go('implementation');assert(!await page.isVisible('#implementationReceiptFiles'));
  await click('#implementationReceiptDetails summary');assert(await page.isVisible('#implementationReceiptFiles'));
  await page.close();console.log(width,JSON.stringify(errors));return errors;
}
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const errors=[];
    for(const [w,h] of [[1440,900],[375,812],[820,920]]) errors.push(...await run(browser,w,h));
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>server.close());
